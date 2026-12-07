'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { open, realpath, stat, readFile, rename, unlink } = fs.promises;

const stopped = new Set(['failed', 'interrupted', 'stopped', 'offline_confirmed', 'transfer_failed']);
const sha256 = /^[a-f0-9]{64}$/;

function absolute(value, label) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0'))
    throw Error(label + '应为绝对路径');
  return path.resolve(value);
}

function equalPath(a, b) {
  return path.relative(a, b) === '';
}

async function originalPath(value) {
  const actual = await realpath(value);
  if (!equalPath(value, actual)) throw Error('路径已移动或经过链接，请重新核对本批成品');
  return actual;
}

function imageUrl(value, apiBase) {
  const origin = new URL(apiBase).origin;
  if (typeof value !== 'string' || !value.startsWith(origin + '/img/') ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(value.slice((origin + '/img/').length)))
    throw Error('链接与本批云图服务的公开图片地址不符');
  return value;
}

async function loadHandoff(manifestPath, apiBase) {
  const inputPath = await originalPath(absolute(manifestPath, '清单'));
  const input = await stat(inputPath);
  if (!input.isFile() || input.size > 256 * 1024 * 1024) throw Error('清单文件无效或过大');
  const doc = JSON.parse((await readFile(inputPath, 'utf8')).replace(/^\uFEFF/, ''));
  if (doc.schema_version !== 1 || typeof doc.batch_id !== 'string' ||
      !doc.batch_id.trim() || doc.batch_id.length > 150) throw Error('批次标识或清单版本无效');
  if (doc.handoff_state !== 'released' || doc.render !== 'done' || !stopped.has(doc.upload))
    throw Error('请等原上传明确停止、成品齐全并完成交接，再提交备用上传');
  const scope = doc.source_scope;
  if (doc.source_api_base != null && doc.source_api_base !== new URL(apiBase).origin)
    throw Error('原批次使用的云图服务与本机配置不一致');
  if (scope && (scope.owner_id !== 'mockup-psd' || scope.operator_id !== 'mockup-psd' || scope.group_id !== 'mockup-carousel'))
    throw Error('交接清单来自另一个账号或业务组');
  if (!Array.isArray(doc.results) || !Number.isSafeInteger(doc.image_count) ||
      doc.image_count < 1 || doc.results.length !== doc.image_count) throw Error('清单缺少本批的完整图位');
  const directory = path.dirname(inputPath);
  const root = await originalPath(absolute(doc.output_root, '成品目录'));
  if (!equalPath(directory, path.dirname(root)) || !(await stat(root)).isDirectory())
    throw Error('成品目录必须位于这份交接清单所在的批次目录');
  const slots = new Set(), paths = new Set();
  const rows = doc.results.map((row, index) => {
    if (typeof row?.sku !== 'string' || !row.sku.trim() || row.sku !== row.sku.trim() ||
        row.sku.length > 200 || !Number.isInteger(row.slot) || row.slot < 1 || row.slot > 9 ||
        typeof row.sha256 !== 'string' || !sha256.test(row.sha256) || row.error)
      throw Error('第 ' + (index + 1) + ' 行的 SKU、图位、成品哈希或渲染状态无效');
    const local = absolute(row.local_path, '成品');
    const relative = path.relative(root, local).split(path.sep).join('/');
    if (!relative || relative.length > 1024 || /[:\u0000-\u001f]/.test(relative) ||
        relative === '..' || relative.startsWith('../') || path.isAbsolute(relative) ||
        !/\.jpe?g$/i.test(relative) || typeof row.relative_path !== 'string' ||
        row.relative_path.replaceAll('\\', '/') !== relative)
      throw Error('成品路径与登记的批次位置不符：' + row.sku + ' 图位 ' + row.slot);
    const key = JSON.stringify([row.sku, row.slot]);
    const pathKey = process.platform === 'win32' ? relative.toLowerCase() : relative;
    if (slots.has(key) || paths.has(pathKey)) throw Error('成品清单的 SKU 图位或文件路径重复');
    slots.add(key);
    paths.add(pathKey);
    return { id: String(index + 1), sku: row.sku, slot: row.slot, local_path: local,
      relative_path: relative, sha256: row.sha256, url: row.url == null || row.url === '' ? null : imageUrl(row.url, apiBase) };
  });
  return { batch_id: doc.batch_id, output_root: root, directory, rows };
}

async function inspectImage(row, signal) {
  const file = await open(await originalPath(row.local_path), 'r');
  try {
    const before = await file.stat();
    if (!before.isFile() || before.size < 3 || before.size > 50 * 1024 * 1024)
      throw Error('成品文件大小不符合云图限制');
    const signature = Buffer.alloc(3);
    await file.read(signature, 0, 3, 0);
    if (!signature.equals(Buffer.from([0xff, 0xd8, 0xff]))) throw Error('成品并非 JPG');
    const digest = createHash('sha256');
    for await (const chunk of file.createReadStream({ start: 0, autoClose: false, signal })) digest.update(chunk);
    const after = await file.stat();
    if (digest.digest('hex') !== row.sha256 || after.size !== before.size || after.mtimeMs !== before.mtimeMs)
      throw Error('成品与交接清单的 SHA-256 不符');
    return before.size;
  } finally { await file.close(); }
}

async function checkLink(url, size, signal, expectedSha) {
  const deadline = AbortSignal.timeout(30000 + Math.ceil(size / 262144) * 1000);
  try {
    const response = await fetch(url, { redirect: 'error',
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404 || response.status === 410) return false;
      throw Object.assign(Error('云图链接核验失败（HTTP ' + response.status + '）'),
        { code: 'LINK_CHECK_HTTP', retryable: response.status === 408 || response.status === 429 || response.status >= 500 });
    }
    const length = response.headers.get('content-length');
    if (!response.body || response.headers.get('content-type')?.split(';')[0] !== 'image/jpeg' ||
        (length !== null && Number(length) !== size)) {
      await response.body?.cancel();
      return false;
    }
    // Packed objects have a pack ETag, and individual older objects can have no
    // SHA-256 header. Hash the public bytes so equal-sized images cannot trade slots.
    const digest = createHash('sha256');
    let received = 0;
    for await (const chunk of response.body) {
      received += chunk.byteLength;
      if (received > size) return false;
      digest.update(chunk);
    }
    return received === size && digest.digest('hex') === expectedSha;
  } catch (error) {
    signal?.throwIfAborted();
    if (error.code === 'LINK_CHECK_HTTP') throw error;
    throw Object.assign(Error('无法连接云图核验已有链接，请用原任务重试'), { code: 'LINK_CHECK_NETWORK', retryable: true });
  }
}

async function prepareRows(rows, verify = checkLink, signal) {
  const prepared = new Array(rows.length);
  const stop = new AbortController();
  const cancel = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  let cursor = 0;
  async function next() {
    for (;;) {
      cancel.throwIfAborted();
      const position = cursor++;
      if (position >= rows.length) return;
      const row = rows[position];
      try {
        const size = await inspectImage(row, cancel);
        const existing = row.url && await verify(row.url, size, cancel, row.sha256);
        prepared[position] = { ...row, size, url: existing ? row.url : null };
      } catch (error) {
        if (!stop.signal.aborted) stop.abort(Object.assign(Error(row.sku + ' 图位 ' + row.slot + '：' + error.message),
          { code: error.code, retryable: error.retryable }));
        throw stop.signal.reason;
      }
    }
  }
  // Bound disk reads and public link checks even for multi-thousand-image batches.
  await Promise.all(Array.from({ length: Math.min(4, rows.length) }, next));
  return prepared;
}

function deliveryPaths(directory, id) {
  const stem = path.join(directory, '云图链接清单-' + id);
  return { manifest_path: stem + '.json', workbook_path: stem + '.xlsx' };
}

async function publish(file, bytes) {
  try {
    const previous = await readFile(file);
    if (!previous.equals(bytes)) throw Error('同名交付文件已被修改，请保留原件后再恢复：' + path.basename(file));
    return;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await fs.promises.writeFile(temporary, bytes, { flag: 'wx' });
    await rename(temporary, file);
  } finally { await unlink(temporary).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
}

async function publishResults(job, rows, receipts) {
  const Excel = require('exceljs/dist/exceljs.min.js');
  const book = new Excel.Workbook();
  book.created = book.modified = new Date(job.created);
  const sheet = book.addWorksheet('产品图片链接');
  const bySku = new Map();
  let lastSlot = 1;
  const results = rows.map(row => {
    const url = row.url || receipts.get(row.id);
    if (!url) throw Error('尚缺少服务端确认的链接：' + row.sku + ' 图位 ' + row.slot);
    if (!bySku.has(row.sku)) bySku.set(row.sku, []);
    bySku.get(row.sku)[row.slot] = url;
    lastSlot = Math.max(lastSlot, row.slot);
    return { sku: row.sku, slot: row.slot, local_path: row.local_path, relative_path: row.relative_path,
      sha256: row.sha256, url, source: row.url ? 'taotu' : 'yuntu' };
  });
  sheet.addRow(['SKU', ...Array.from({ length: lastSlot }, (_, i) => '图片' + (i + 1))]);
  for (const [sku, links] of bySku) sheet.addRow([sku, ...Array.from({ length: lastSlot }, (_, i) => links[i + 1] ?? null)]);
  sheet.getRow(1).font = { bold: true };
  sheet.getColumn(1).width = 26;
  for (let col = 2; col <= lastSlot + 1; col++) sheet.getColumn(col).width = 54;
  const paths = deliveryPaths(job.directory, job.id);
  await originalPath(job.directory);
  // JSON is the commit marker. On a crash between publications, keep the workbook
  // that was already written for this run and validate its actual cells on retry.
  let existing;
  try { existing = await readFile(paths.workbook_path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (existing) {
    const prior = new Excel.Workbook();
    await prior.xlsx.load(existing);
    const priorSheet = prior.getWorksheet('产品图片链接');
    if (!priorSheet || prior.worksheets.length !== 1 ||
        JSON.stringify(priorSheet.getSheetValues()) !== JSON.stringify(sheet.getSheetValues()))
      throw Error('同名链接工作簿内容已改变，请核对后恢复');
  } else {
    await publish(paths.workbook_path, Buffer.from(await book.xlsx.writeBuffer()));
  }
  const manifest = { schema_version: 1, batch_id: job.batch_id, upload_id: job.id,
    image_count: results.length, confirmed_count: results.length, ready_to_fill: true, results };
  await publish(paths.manifest_path, Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));
}

module.exports = { loadHandoff, prepareRows, publishResults, deliveryPaths, imageUrl };
