'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const INITIAL_EXPORT_PAGE_SIZE = 500;
const MAX_EXPORT_PAGE_SIZE = 4000;
const INLINE_JSON_ROW_LIMIT = 500;

const numericOrder = new Intl.Collator('zh-CN', { numeric: true });
const natural = (a, b) => (a === b ? 0 : numericOrder.compare(a, b) || a.localeCompare(b));

function productTable(files) {
  const products = new Map();
  let largest = 0;
  for (const file of files) {
    const parts = String(file.relativePath || file.name).replaceAll('\\', '/').split('/').filter(Boolean);
    const name = parts.pop() || file.name;
    const folder = parts.join('/');
    if (!folder) {
      throw Error('按产品导出需要产品文件夹，请选择 detail（逐张明细）或按产品文件夹重新上传');
    }
    const owner = JSON.stringify([file.groupId || '', file.taskId || '']);
    let product = products.get(folder);
    if (product && product.owner !== owner) {
      throw Error(`产品目录 ${folder} 来自不同上传任务或业务账号，请在单个任务内导出，或选择 detail（逐张明细）`);
    }
    if (!product) {
      product = { owner, files: [] };
      products.set(folder, product);
    }
    product.files.push({ name, url: file.url });
    largest = Math.max(largest, product.files.length);
  }
  const folders = [...products.keys()].sort(natural);
  return {
    headers: ['文件夹名', ...Array.from({ length: largest }, (_, i) => '图片' + (i + 1))],
    rows: folders.map(folder => {
      const links = products.get(folder).files.sort((a, b) => natural(a.name, b.name) || natural(a.url, b.url));
      return [folder.split('/').at(-1), ...Array.from({ length: largest }, (_, i) => links[i]?.url || '')];
    }),
  };
}

function localDateFormatter() {
  const formatter = new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric', hour12: false,
  });
  return value => {
    if (!value) return '—';
    const instant = new Date(value);
    return Number.isNaN(instant.getTime()) ? String(value) : formatter.format(instant);
  };
}

function detailTable(files, sort = 'name', formatDate = localDateFormatter()) {
  const sorted = [...files].sort((a, b) =>
    sort === 'createdAt'
      ? String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
      : natural(a.name, b.name) || natural(a.relativePath, b.relativePath)
  );
  return {
    headers: ['文件名', '目录', '图片链接', '文件大小（字节）', '上传时间'],
    rows: sorted.map(file => [file.name, file.relativePath, file.url, file.size, formatDate(file.createdAt)]),
  };
}

function safeSpreadsheetCell(value) {
  if (typeof value === 'number') return value;
  const text = String(value ?? '');
  return /^[=+@\t\r-]/.test(text) ? "'" + text : text;
}

async function atomicWrite(targetPath, buffer) {
  const resolved = path.resolve(targetPath);
  await fs.promises.mkdir(path.dirname(resolved), { recursive: true });
  const temp = resolved + '.' + randomUUID() + '.tmp';
  try {
    await fs.promises.writeFile(temp, buffer, { flag: 'wx' });
    await fs.promises.rename(temp, resolved);
  } finally {
    await fs.promises.unlink(temp).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  return resolved;
}

async function fetchVerifiedExportSnapshot(apiClient, { taskId, groupId, fileIds } = {}) {
  let pageSize = INITIAL_EXPORT_PAGE_SIZE;
  const baseQuery = {};
  if (taskId) baseQuery.taskId = taskId;
  else if (groupId) baseQuery.groupId = groupId;
  if (Array.isArray(fileIds) && fileIds.length) baseQuery.id = fileIds;

  const filesByUrl = new Map();
  const seenCursors = new Set();
  let snapshot = 'new';
  let cursor;
  let counts;

  for (;;) {
    let page;
    try {
      page = await apiClient.request('/export', {
        query: { ...baseQuery, snapshot, limit: pageSize, ...(cursor ? { cursor } : {}) },
        timeoutMs: 25000,
      });
    } catch (error) {
      if (pageSize <= INITIAL_EXPORT_PAGE_SIZE || error.code !== 'NETWORK_ERROR') throw error;
      pageSize = INITIAL_EXPORT_PAGE_SIZE;
      continue;
    }

    if (!Array.isArray(page.files) || page.files.length > pageSize ||
        typeof page.snapshot !== 'string' || !page.snapshot ||
        typeof page.snapshotAt !== 'string' || !Number.isFinite(Date.parse(page.snapshotAt)) ||
        !Number.isSafeInteger(page.eligibleCount) || page.eligibleCount < 0 ||
        !Number.isSafeInteger(page.unfinishedCount) || page.unfinishedCount < 0) {
      throw Error('导出响应格式错误，请重试');
    }

    if (!counts) {
      snapshot = page.snapshot;
      if (Number.isSafeInteger(page.maxPageSize) && page.maxPageSize > pageSize) {
        pageSize = Math.min(page.maxPageSize, MAX_EXPORT_PAGE_SIZE);
      }
      counts = {
        snapshotAt: page.snapshotAt,
        eligibleCount: page.eligibleCount,
        unfinishedCount: page.unfinishedCount,
      };
    } else if (page.snapshot !== snapshot || page.snapshotAt !== counts.snapshotAt ||
               page.eligibleCount !== counts.eligibleCount || page.unfinishedCount !== counts.unfinishedCount) {
      throw Error('导出快照已改变，请重新导出');
    }

    for (const file of page.files) {
      if (typeof file.url !== 'string' || !file.url || filesByUrl.has(file.url)) {
        throw Error('导出分页异常，请重新导出');
      }
      filesByUrl.set(file.url, file);
    }

    const next = page.nextCursor;
    if (next === null) break;
    if (typeof next !== 'string' || !next || seenCursors.has(next) ||
        !page.files.length || filesByUrl.size >= counts.eligibleCount) {
      throw Error('导出分页异常，请重新导出');
    }
    seenCursors.add(next);
    cursor = next;
  }

  const files = [...filesByUrl.values()];
  if (files.length !== counts.eligibleCount) {
    throw Error('导出期间有图片到期或被删除，请重新导出');
  }
  if (!files.length) {
    throw Error('没有可导出的成功图片');
  }

  const verified = await apiClient.request('/export', {
    query: { ...baseQuery, snapshot, limit: INITIAL_EXPORT_PAGE_SIZE, verify: 1 },
    timeoutMs: 25000,
  });
  if (verified.verified !== true) {
    throw Error('导出快照核对失败，请重新导出');
  }

  return { files, counts };
}

async function exportLinks(apiClient, {
  dataRoot,
  taskId,
  groupId,
  fileIds,
  layout = 'product',
  format = 'xlsx',
  sort = 'name',
  outputPath,
} = {}) {
  if (!['product', 'detail'].includes(layout)) throw Error('layout 必须为 product 或 detail');
  if (!['xlsx', 'csv', 'json'].includes(format)) throw Error('format 必须为 xlsx、csv 或 json');
  if (!['name', 'createdAt'].includes(sort)) throw Error('sort 必须为 name 或 createdAt');
  if (outputPath !== undefined && (typeof outputPath !== 'string' || !path.isAbsolute(outputPath) || outputPath.includes('\0'))) {
    throw Error('output_path 必须为有效的绝对路径');
  }

  const { files, counts } = await fetchVerifiedExportSnapshot(apiClient, { taskId, groupId, fileIds });
  const table = layout === 'product' ? productTable(files) : detailTable(files, sort);

  const dateStamp = new Date().toISOString().slice(0, 10);
  const defaultFileName = `云图${layout === 'product' ? '产品' : ''}链接-${dateStamp}-${randomUUID().slice(0, 8)}.${format}`;
  const defaultOut = () => path.join(dataRoot, 'exports', defaultFileName);

  let savedPath = null;
  if (format === 'xlsx') {
    const Excel = require('exceljs/dist/exceljs.min.js');
    const workbook = new Excel.Workbook();
    const sheet = workbook.addWorksheet(layout === 'product' ? '产品图片链接' : '图片链接');
    const data = table.rows.map(row => row.map(safeSpreadsheetCell));
    sheet.addRow(table.headers);
    for (const row of data) sheet.addRow(row);
    sheet.columns = layout === 'product'
      ? table.headers.map((_, index) => ({ width: index === 0 ? 28 : 85 }))
      : [{ width: 32 }, { width: 45 }, { width: 85 }, { width: 20 }, { width: 25 }];
    sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2466FF' } };
    sheet.views = [{ state: 'frozen', ySplit: 1, xSplit: layout === 'product' ? 1 : 0 }];
    if (layout === 'product') sheet.getColumn(1).numFmt = '@';
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
    savedPath = await atomicWrite(outputPath || defaultOut(), buffer);
  } else if (format === 'csv') {
    const data = table.rows.map(row => row.map(safeSpreadsheetCell));
    const csv = [table.headers, ...data]
      .map(row => row.map(value => '"' + String(value ?? '').replaceAll('"', '""') + '"').join(','))
      .join('\r\n');
    savedPath = await atomicWrite(outputPath || defaultOut(), Buffer.from('\uFEFF' + csv, 'utf8'));
  } else {
    const payload = {
      layout,
      snapshot_at: counts.snapshotAt,
      eligible_count: counts.eligibleCount,
      unfinished_count: counts.unfinishedCount,
      row_count: table.rows.length,
      headers: table.headers,
      rows: table.rows,
    };
    if (outputPath || table.rows.length > INLINE_JSON_ROW_LIMIT) {
      savedPath = await atomicWrite(outputPath || defaultOut(), Buffer.from(JSON.stringify(payload, null, 2) + '\n', 'utf8'));
    }
    const truncated = table.rows.length > INLINE_JSON_ROW_LIMIT;
    return {
      ok: true,
      layout,
      format,
      verified: true,
      snapshot_at: counts.snapshotAt,
      image_count: files.length,
      row_count: table.rows.length,
      unfinished_count: counts.unfinishedCount,
      output_path: savedPath,
      truncated,
      headers: table.headers,
      rows: truncated ? table.rows.slice(0, 200) : table.rows,
    };
  }

  return {
    ok: true,
    layout,
    format,
    verified: true,
    snapshot_at: counts.snapshotAt,
    image_count: files.length,
    row_count: table.rows.length,
    unfinished_count: counts.unfinishedCount,
    output_path: savedPath,
    headers: table.headers,
    sample_rows: table.rows.slice(0, 10),
  };
}

module.exports = { productTable, detailTable, exportLinks, fetchVerifiedExportSnapshot };
