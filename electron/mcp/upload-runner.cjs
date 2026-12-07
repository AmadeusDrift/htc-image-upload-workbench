'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { setTimeout: delay } = require('node:timers/promises');
const { nextGroup } = require('../upload-groups.cjs');
const { validateUploadTarget } = require('../security.cjs');
const { uploadHeaders } = require('../native-upload.cjs');
const { storageFailure, transferDeadline } = require('../upload-policy.mjs');

const MAX_FILES_PER_GROUP = 20000;
const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
const MAX_CONCURRENCY = 20;
const REGISTER_CHUNK = 100;
const UUID_RE = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const HEX64_RE = /^[a-f\d]{64}$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function requireUuid(value, label = '任务 ID') {
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw Error(`${label}必须为有效的 UUID`);
  return value.toLowerCase();
}

function processExists(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

function workerLock(dataRoot, jobId) {
  const folder = path.join(dataRoot, 'general-jobs', jobId);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(path.join(folder, 'worker-lock.sqlite3'));
  try {
    lock.exec('BEGIN EXCLUSIVE');
    return lock;
  } catch (error) {
    lock.close();
    if (error.errcode === 5 || error.errcode === 6) return null;
    throw error;
  }
}

async function scanSources({ paths, recurse = true, checkDuplicates = true, signal } = {}) {
  if (!Array.isArray(paths) || !paths.length) {
    throw Error('请至少提供一个本地图片文件或文件夹绝对路径');
  }
  const normalized = [];
  for (const raw of paths) {
    if (typeof raw !== 'string' || !path.isAbsolute(raw) || raw.includes('\0')) {
      throw Error('路径必须为有效的本地绝对路径：' + String(raw));
    }
    const full = path.resolve(raw);
    let stat;
    try {
      stat = await fs.promises.lstat(full);
    } catch {
      throw Error('找不到本地路径：' + full);
    }
    if (stat.isSymbolicLink()) throw Error('不支持符号链接或目录重定向：' + full);
    if (!stat.isFile() && !stat.isDirectory()) throw Error('路径不是普通文件或文件夹：' + full);
    normalized.push(full);
  }

  const selection = { paths: normalized, recurse: recurse !== false };
  const groups = [];
  const seenDuplicates = new Set();
  let duplicateSkipped = 0;
  let totalFiles = 0;
  let totalBytes = 0;
  let cursor = null;

  for (;;) {
    signal?.throwIfAborted();
    const batch = await nextGroup(selection, cursor, MAX_FILES_PER_GROUP, signal);
    const accepted = [];
    for (const file of batch.files) {
      if (checkDuplicates) {
        const dupKey = `${file.relativePath}\0${file.name}\0${file.size}`;
        if (seenDuplicates.has(dupKey)) {
          duplicateSkipped++;
          continue;
        }
        seenDuplicates.add(dupKey);
      }
      accepted.push(file);
      totalFiles++;
      totalBytes += file.size;
    }
    if (accepted.length) groups.push(accepted);
    if (batch.done) break;
    cursor = batch.cursor;
  }

  return {
    paths: normalized,
    recurse: recurse !== false,
    check_duplicates: checkDuplicates !== false,
    total_files: totalFiles,
    total_bytes: totalBytes,
    group_count: groups.length,
    duplicate_skipped: duplicateSkipped,
    groups_summary: groups.map((items, index) => ({
      group_index: index + 1,
      file_count: items.length,
      bytes: items.reduce((sum, item) => sum + item.size, 0),
    })),
    sample_files: groups.flat().slice(0, 20).map(item => ({
      name: item.name,
      relative_path: item.relativePath,
      size: item.size,
      content_type: item.contentType,
    })),
    groups,
  };
}

async function computeFileSha256(filePath, expectedSize, signal) {
  let fh;
  try {
    const statBefore = await fs.promises.lstat(filePath);
    if (!statBefore.isFile() || statBefore.isSymbolicLink()) throw Error('源文件不可读或已变为符号链接');
    if (statBefore.size < 1 || statBefore.size > MAX_IMAGE_BYTES) throw Error('单图大小超出 50 MB 限制');
    if (expectedSize !== undefined && statBefore.size !== expectedSize) throw Error('源文件大小已变化');
    fh = await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const hash = createHash('sha256');
    const chunks = [];
    const buf = Buffer.allocUnsafe(Math.min(1024 * 1024, statBefore.size));
    let offset = 0;
    while (offset < statBefore.size) {
      signal?.throwIfAborted();
      const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, statBefore.size - offset), offset);
      if (!bytesRead) throw Error('源文件读取不完整');
      const slice = Buffer.from(buf.subarray(0, bytesRead));
      hash.update(slice);
      chunks.push(slice);
      offset += bytesRead;
    }
    const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, statBefore.size);
    return { bytes, sha256: hash.digest('hex'), size: statBefore.size };
  } finally {
    if (fh) await fh.close();
  }
}

let cachedSharp;
function tryLoadSharp() {
  if (cachedSharp !== undefined) return cachedSharp;
  const candidates = [
    'sharp',
    path.join(__dirname, '..', 'app.asar.unpacked', 'node_modules', 'sharp'),
    path.join(__dirname, '..', '..', 'node_modules', 'sharp'),
  ];
  for (const candidate of candidates) {
    try {
      cachedSharp = require(candidate);
      return cachedSharp;
    } catch {}
  }
  cachedSharp = null;
  return cachedSharp;
}

async function prepareBytesForUpload(item, { compressPng, jpegQuality }, signal) {
  const loaded = await computeFileSha256(item.local_path, undefined, signal);
  if (!compressPng || !['image/png', 'image/jpeg'].includes(item.content_type)) {
    return {
      bytes: loaded.bytes,
      size: loaded.size,
      sha256: loaded.sha256,
      contentType: item.content_type,
      name: item.name,
      relativePath: item.relative_path,
    };
  }
  const sharp = tryLoadSharp();
  if (!sharp) {
    return {
      bytes: loaded.bytes,
      size: loaded.size,
      sha256: loaded.sha256,
      contentType: item.content_type,
      name: item.name,
      relativePath: item.relative_path,
    };
  }
  try {
    const metadata = await sharp(loaded.bytes, { failOn: 'error' }).metadata();
    if (!['png', 'jpeg'].includes(metadata.format)) {
      return { bytes: loaded.bytes, size: loaded.size, sha256: loaded.sha256, contentType: item.content_type, name: item.name, relativePath: item.relative_path };
    }
    if (metadata.format === 'png') {
      const stats = await sharp(loaded.bytes, { failOn: 'error' }).stats();
      if (!stats.isOpaque) {
        return { bytes: loaded.bytes, size: loaded.size, sha256: loaded.sha256, contentType: item.content_type, name: item.name, relativePath: item.relative_path };
      }
    }
    const quality = Math.max(80, Math.min(95, Math.round(jpegQuality || 90)));
    const compressed = await sharp(loaded.bytes, { failOn: 'error' })
      .removeAlpha()
      .withIccProfile('srgb')
      .jpeg({ quality, chromaSubsampling: '4:4:4' })
      .toBuffer();
    if (compressed.length >= loaded.size || compressed.length > MAX_IMAGE_BYTES) {
      return { bytes: loaded.bytes, size: loaded.size, sha256: loaded.sha256, contentType: item.content_type, name: item.name, relativePath: item.relative_path };
    }
    const toJpg = text => text.replace(/\.[^./\\]+$/, '') + '.jpg';
    return {
      bytes: compressed,
      size: compressed.length,
      sha256: createHash('sha256').update(compressed).digest('hex'),
      contentType: 'image/jpeg',
      name: toJpg(item.name),
      relativePath: toJpg(item.relative_path),
    };
  } catch {
    return {
      bytes: loaded.bytes,
      size: loaded.size,
      sha256: loaded.sha256,
      contentType: item.content_type,
      name: item.name,
      relativePath: item.relative_path,
    };
  }
}

function validateTarget(uploadUrl, fileId, apiOrigin, uploadHost) {
  const url = new URL(uploadUrl);
  const serviceUrl = new URL(apiOrigin);
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname) && serviceUrl.protocol === 'http:') {
    if (uploadHost && url.host !== uploadHost) throw Error('上传目标主机不匹配');
    if (url.username || url.password || url.hash) throw Error('上传地址无效');
  } else {
    validateUploadTarget(uploadUrl, uploadHost);
  }
  if (!HEX64_RE.test(url.searchParams.get('X-Amz-Signature') || '') ||
      !url.searchParams.get('X-Amz-SignedHeaders')?.split(';').includes('host') ||
      !url.pathname.endsWith('/images/' + fileId)) {
    throw Error('云图签名上传地址无效');
  }
  return url;
}

async function putObject(fetcher, { target, headers, bytes, expiresAt, signal }) {
  const remaining = transferDeadline(bytes.length, expiresAt) - Date.now();
  if (remaining <= 0) {
    throw Object.assign(Error('本次上传授权已过期'), { code: 'SIGNATURE_EXPIRED', retryable: true });
  }
  const timeout = AbortSignal.timeout(remaining);
  try {
    const response = await fetcher(target.toString(), {
      method: 'PUT',
      redirect: 'error',
      headers,
      body: bytes,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      let body = '';
      for await (const chunk of response.body || []) {
        body += Buffer.from(chunk.subarray(0, 8192 - body.length)).toString();
        if (body.length >= 8192) break;
      }
      const failure = storageFailure(response.status, body, response.headers?.get?.('retry-after'));
      const err = Object.assign(new Error(failure.message), {
        code: failure.kind === 'signature-expired' ? 'SIGNATURE_EXPIRED' : failure.kind === 'auth' ? 'STORAGE_AUTH' : 'STORAGE_ERROR',
        retryable: failure.retryable || failure.kind === 'signature-expired',
        retryAfterMs: failure.retryAfter ? Math.min(30000, failure.retryAfter * 1000) : undefined,
      });
      throw err;
    }
    await response.body?.cancel();
  } catch (error) {
    if (signal?.aborted) throw Object.assign(Error('上传已暂停或取消'), { code: 'ABORTED', retryable: true });
    if (typeof error.retryable === 'boolean') throw error;
    throw Object.assign(Error(timeout.aborted ? '图片上传超时' : '存储连接中断：' + (error?.message || error)), {
      code: 'NETWORK_ERROR',
      retryable: true,
    });
  }
}

function openGeneralUploads({ dataRoot, apiClient, launch, fetchImpl } = {}) {
  fs.mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  const fetcher = fetchImpl || globalThis.fetch;
  const db = new DatabaseSync(path.join(dataRoot, 'general-uploads.sqlite3'));
  db.exec(`PRAGMA busy_timeout=10000;
    PRAGMA journal_mode=WAL;
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS upload_jobs(
      id TEXT PRIMARY KEY,
      request_id TEXT UNIQUE,
      user_id TEXT NOT NULL,
      username TEXT NOT NULL,
      group_id TEXT NOT NULL,
      name TEXT NOT NULL,
      options_json TEXT NOT NULL,
      paths_json TEXT NOT NULL,
      status TEXT NOT NULL,
      token TEXT,
      pid INTEGER,
      heartbeat INTEGER,
      total_files INTEGER NOT NULL,
      total_bytes INTEGER NOT NULL,
      skipped_files INTEGER NOT NULL DEFAULT 0,
      total_groups INTEGER NOT NULL,
      current_group INTEGER NOT NULL DEFAULT 1,
      group_task_ids_json TEXT NOT NULL DEFAULT '{}',
      error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      finished_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS upload_items(
      job_id TEXT NOT NULL REFERENCES upload_jobs(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      group_index INTEGER NOT NULL,
      item_id TEXT NOT NULL,
      local_path TEXT NOT NULL,
      name TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      size INTEGER NOT NULL,
      content_type TEXT NOT NULL,
      sha256 TEXT,
      remote_task_id TEXT,
      remote_file_id TEXT,
      url TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      error TEXT,
      PRIMARY KEY(job_id, item_id)
    );
    CREATE INDEX IF NOT EXISTS upload_items_job_group ON upload_items(job_id, group_index, status, seq);`);

  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function formatJob(jobId, includeSamples = true) {
    const row = db.prepare('SELECT * FROM upload_jobs WHERE id=?').get(jobId);
    if (!row) throw Error('找不到本机上传任务：' + jobId);
    const counts = db.prepare(`SELECT
      SUM(CASE WHEN status='success' THEN 1 ELSE 0 END) AS uploaded_files,
      SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed_files,
      SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending_files
      FROM upload_items WHERE job_id=?`).get(jobId);
    const uploaded = Number(counts?.uploaded_files || 0);
    const failed = Number(counts?.failed_files || 0);
    const pending = Number(counts?.pending_files || 0);
    const progress = row.total_files > 0 ? Math.round(((uploaded + failed) / row.total_files) * 100) : 100;
    const remoteTaskIds = Object.values(JSON.parse(row.group_task_ids_json || '{}')).filter(Boolean);
    const base = {
      job_id: row.id,
      request_id: row.request_id,
      name: row.name,
      username: row.username,
      group_id: row.group_id,
      status: row.status,
      total_files: row.total_files,
      total_bytes: row.total_bytes,
      uploaded_files: uploaded,
      failed_files: failed,
      pending_files: pending,
      skipped_files: row.skipped_files,
      progress_percent: progress,
      current_group: row.current_group,
      total_groups: row.total_groups,
      remote_task_ids: remoteTaskIds,
      error: row.error || null,
      created_at: new Date(row.created_at).toISOString(),
      updated_at: new Date(row.updated_at).toISOString(),
      finished_at: row.finished_at ? new Date(row.finished_at).toISOString() : null,
    };
    if (!includeSamples) return base;
    const failedSample = db.prepare(`SELECT item_id,relative_path,error FROM upload_items
      WHERE job_id=? AND status='failed' ORDER BY seq LIMIT 30`).all(jobId);
    const confirmedSample = db.prepare(`SELECT item_id,relative_path,url FROM upload_items
      WHERE job_id=? AND status='success' ORDER BY seq LIMIT 20`).all(jobId);
    return {
      ...base,
      failed_items_sample: failedSample,
      confirmed_urls_sample: confirmedSample,
    };
  }

  function wake(jobId) {
    const token = transaction(() => {
      const row = db.prepare('SELECT status,pid,heartbeat FROM upload_jobs WHERE id=?').get(jobId);
      if (!row) throw Error('找不到本机上传任务');
      const age = Date.now() - (row.heartbeat || 0);
      const dead = (row.status === 'starting' && age > 20000) ||
        (['running', 'pausing', 'cancelling'].includes(row.status) && (!processExists(row.pid) || age > 300000));
      if (dead) {
        const available = workerLock(dataRoot, jobId);
        if (!available) return null;
        available.close();
      }
      if (row.status === 'pausing' && dead) {
        db.prepare("UPDATE upload_jobs SET status='paused',token=NULL,pid=NULL,updated_at=? WHERE id=?").run(Date.now(), jobId);
        return null;
      }
      if (row.status === 'cancelling' && dead) {
        db.prepare("UPDATE upload_jobs SET status='cancelled',token=NULL,pid=NULL,finished_at=?,updated_at=? WHERE id=?").run(Date.now(), Date.now(), jobId);
        return null;
      }
      if (row.status !== 'queued' && !dead) return null;
      const value = randomUUID();
      const now = Date.now();
      db.prepare("UPDATE upload_jobs SET status='starting',token=?,pid=NULL,heartbeat=?,updated_at=? WHERE id=?")
        .run(value, now, now, jobId);
      return value;
    });
    if (token) {
      const failed = () => db.prepare(`UPDATE upload_jobs SET status='failed',token=NULL,error='无法启动本机通用上传进程',updated_at=?
        WHERE id=? AND token=? AND status='starting'`).run(Date.now(), jobId, token);
      try {
        launch(jobId, token, failed);
      } catch {
        failed();
      }
    }
  }

  async function createJob({
    paths,
    groupId,
    name,
    recurse = true,
    checkDuplicates = true,
    compressPng = false,
    jpegQuality = 90,
    requestId,
  } = {}) {
    const normalizedRequestId = requestId ? requireUuid(requestId, 'request_id') : randomUUID();
    const existing = db.prepare('SELECT id FROM upload_jobs WHERE request_id=?').get(normalizedRequestId);
    if (existing) {
      wake(existing.id);
      return formatJob(existing.id, true);
    }

    const session = await apiClient.me();
    if (!session.authenticated || !session.user) {
      throw Error('当前未登录云图工作台，请先调用 auth_session 登录或免密进入');
    }
    const activeGroups = (session.groups || []).filter(g => g.status !== 'disabled');
    const resolvedGroupId = groupId || session.default_group_id || activeGroups[0]?.id;
    if (!resolvedGroupId) throw Error('当前账号没有可用的业务账号，请指定 group_id 或联系管理员分配');
    const targetGroup = activeGroups.find(g => g.id === resolvedGroupId);
    if (!targetGroup && session.user.role !== 'admin') {
      throw Error('当前账号没有所选业务账号的操作权限：' + resolvedGroupId);
    }
    if (session.user.role !== 'admin' && !session.user.permissions?.upload) {
      throw Error('当前账号缺少上传权限');
    }

    const scanned = await scanSources({ paths, recurse, checkDuplicates });
    if (!scanned.total_files) {
      throw Error('所选路径下没有找到可上传的图片（仅支持 JPG、PNG、WebP，单图最大 50 MB）');
    }

    const jobId = randomUUID();
    const defaultName = path.basename(scanned.paths[0]) || ('图片上传 ' + new Date().toLocaleString('zh-CN', { hour12: false }));
    const taskName = (typeof name === 'string' && name.trim() ? name.trim() : defaultName).slice(0, 180);
    const options = {
      recurse: recurse !== false,
      checkDuplicates: checkDuplicates !== false,
      compressPng: compressPng === true,
      jpegQuality: Math.max(80, Math.min(95, Math.round(Number(jpegQuality) || 90))),
    };

    const now = Date.now();
    const insertItem = db.prepare(`INSERT INTO upload_items
      (job_id,seq,group_index,item_id,local_path,name,relative_path,size,content_type,status)
      VALUES(?,?,?,?,?,?,?,?,?,'pending')`);

    transaction(() => {
      db.prepare(`INSERT INTO upload_jobs
        (id,request_id,user_id,username,group_id,name,options_json,paths_json,status,total_files,total_bytes,skipped_files,total_groups,current_group,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,'queued',?,?,?,?,1,?,?)`).run(
        jobId, normalizedRequestId, session.user.id, session.user.username, resolvedGroupId, taskName,
        JSON.stringify(options), JSON.stringify(scanned.paths),
        scanned.total_files, scanned.total_bytes, scanned.duplicate_skipped, scanned.group_count, now, now,
      );
      let seq = 1;
      for (let gIndex = 0; gIndex < scanned.groups.length; gIndex++) {
        for (const file of scanned.groups[gIndex]) {
          insertItem.run(
            jobId, seq, gIndex + 1, String(seq), file.path, file.name, file.relativePath, file.size, file.contentType,
          );
          seq++;
        }
      }
    });

    wake(jobId);
    return formatJob(jobId, true);
  }

  function listJobs({ limit = 20, status } = {}) {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
    const rows = status
      ? db.prepare('SELECT id FROM upload_jobs WHERE status=? ORDER BY created_at DESC LIMIT ?').all(status, safeLimit)
      : db.prepare('SELECT id FROM upload_jobs ORDER BY created_at DESC LIMIT ?').all(safeLimit);
    return {
      jobs: rows.map(row => formatJob(row.id, false)),
      total: db.prepare('SELECT COUNT(*) AS count FROM upload_jobs').get().count,
    };
  }

  function getJob(jobId, requestId) {
    if (!!jobId === !!requestId) throw Error('请提供 job_id 或 request_id（二选一）');
    const id = jobId
      ? requireUuid(jobId, 'job_id')
      : db.prepare('SELECT id FROM upload_jobs WHERE request_id=?').get(requireUuid(requestId, 'request_id'))?.id;
    if (!id) throw Error('找不到对应的本机上传任务');
    wake(id);
    return formatJob(id, true);
  }

  function controlJob(jobId, action) {
    const id = requireUuid(jobId, 'job_id');
    const row = db.prepare('SELECT status FROM upload_jobs WHERE id=?').get(id);
    if (!row) throw Error('找不到本机上传任务：' + id);
    const now = Date.now();
    if (action === 'pause') {
      db.prepare(`UPDATE upload_jobs SET status=CASE WHEN status='running' THEN 'pausing' ELSE 'paused' END, updated_at=?
        WHERE id=? AND status IN ('queued','starting','running')`).run(now, id);
    } else if (action === 'resume') {
      db.prepare(`UPDATE upload_jobs SET status='queued', error=NULL, updated_at=?
        WHERE id=? AND status IN ('paused','failed','partial')`).run(now, id);
    } else if (action === 'retry_failed') {
      transaction(() => {
        db.prepare("UPDATE upload_items SET status='pending', error=NULL WHERE job_id=? AND status='failed'").run(id);
        db.prepare(`UPDATE upload_jobs SET status='queued', error=NULL, finished_at=NULL, updated_at=?
          WHERE id=? AND status IN ('failed','partial','paused','completed')`).run(now, id);
      });
    } else if (action === 'cancel') {
      db.prepare(`UPDATE upload_jobs SET status=CASE WHEN status='running' THEN 'cancelling' ELSE 'cancelled' END,
        finished_at=CASE WHEN status='running' THEN finished_at ELSE ? END, updated_at=?
        WHERE id=? AND status NOT IN ('completed','cancelled')`).run(now, now, id);
    } else {
      throw Error('未知的任务控制操作：' + action);
    }
    return getJob(id);
  }

  async function runWorker(jobId, claim) {
    const id = requireUuid(jobId, 'job_id');
    const lock = workerLock(dataRoot, id);
    if (!lock) return;
    try {
      const acquired = db.prepare(`UPDATE upload_jobs SET status='running', pid=?, heartbeat=?, updated_at=?
        WHERE id=? AND token=? AND status='starting'`).run(process.pid, Date.now(), Date.now(), id, claim);
      if (!acquired.changes) {
        lock.close();
        return;
      }
    } catch (error) {
      lock.close();
      throw error;
    }

    const abort = new AbortController();
    function keepAlive() {
      const updated = db.prepare("UPDATE upload_jobs SET heartbeat=? WHERE id=? AND token=? AND status='running'")
        .run(Date.now(), id, claim);
      if (!updated.changes) {
        abort.abort(Object.assign(Error('任务已暂停或取消'), { code: 'ABORTED', retryable: true }));
      }
      abort.signal.throwIfAborted();
    }
    const timer = setInterval(() => {
      try {
        keepAlive();
      } catch (error) {
        abort.abort(error);
      }
    }, 800);

    let activeRunId = null;
    try {
      const job = db.prepare('SELECT * FROM upload_jobs WHERE id=?').get(id);
      const options = JSON.parse(job.options_json || '{}');
      const groupTaskIds = JSON.parse(job.group_task_ids_json || '{}');

      const updateItemStmt = db.prepare(`UPDATE upload_items SET name=?, relative_path=?, size=?, content_type=?, sha256=?,
        remote_task_id=?, remote_file_id=?, url=?, status=?, error=? WHERE job_id=? AND item_id=?`);

      for (let groupIndex = 1; groupIndex <= job.total_groups; groupIndex++) {
        keepAlive();
        const pendingRows = db.prepare(`SELECT * FROM upload_items
          WHERE job_id=? AND group_index=? AND status='pending' ORDER BY seq`).all(id, groupIndex);
        if (!pendingRows.length) continue;

        db.prepare('UPDATE upload_jobs SET current_group=?, updated_at=? WHERE id=? AND token=?')
          .run(groupIndex, Date.now(), id, claim);

        let taskId = groupTaskIds[String(groupIndex)];
        if (!taskId) {
          const clientTaskId = createDeterministicUuid(`${id}:${groupIndex}`);
          const groupTaskName = job.total_groups > 1 ? `${job.name} (第 ${groupIndex} 组)` : job.name;
          const created = await apiClient.request('/tasks', {
            method: 'POST',
            body: { groupId: job.group_id, clientTaskId, name: groupTaskName },
            signal: abort.signal,
          });
          taskId = created.task.id;
          groupTaskIds[String(groupIndex)] = taskId;
          db.prepare('UPDATE upload_jobs SET group_task_ids_json=?, updated_at=? WHERE id=? AND token=?')
            .run(JSON.stringify(groupTaskIds), Date.now(), id, claim);
        }

        const runId = randomUUID();
        activeRunId = runId;
        await apiClient.request('/uploads/activity', {
          method: 'POST',
          body: { active: true, runId, demand: Math.min(MAX_CONCURRENCY, pendingRows.length) },
          signal: abort.signal,
        });

        try {
          for (let start = 0; start < pendingRows.length; start += REGISTER_CHUNK) {
            keepAlive();
            const chunk = pendingRows.slice(start, start + REGISTER_CHUNK);
            const preparedList = [];
            for (const item of chunk) {
              keepAlive();
              try {
                const prep = await prepareBytesForUpload(item, options, abort.signal);
                preparedList.push({ item, prep });
              } catch (error) {
                if (abort.signal.aborted) throw error;
                updateItemStmt.run(
                  item.name, item.relative_path, item.size, item.content_type, item.sha256,
                  taskId, item.remote_file_id, null, 'failed', String(error.message || error).slice(0, 400),
                  id, item.item_id,
                );
              }
            }
            if (!preparedList.length) continue;

            const registered = await apiClient.request(`/tasks/${taskId}/files`, {
              method: 'POST',
              body: {
                files: preparedList.map(({ item, prep }) => ({
                  clientId: item.item_id,
                  name: prep.name,
                  relativePath: prep.relativePath,
                  size: prep.size,
                  sha256: prep.sha256,
                  contentType: prep.contentType,
                })),
              },
              signal: abort.signal,
            });

            const byClient = new Map((registered.files || []).map(f => [f.clientId, f]));
            const pendingByFileId = new Map();
            for (const entry of preparedList) {
              const remote = byClient.get(entry.item.item_id);
              if (!remote) {
                updateItemStmt.run(
                  entry.prep.name, entry.prep.relativePath, entry.prep.size, entry.prep.contentType, entry.prep.sha256,
                  taskId, null, null, 'failed', '服务端未返回文件登记记录', id, entry.item.item_id,
                );
                continue;
              }
              if (remote.status === 'success' && remote.url) {
                updateItemStmt.run(
                  entry.prep.name, entry.prep.relativePath, entry.prep.size, entry.prep.contentType, entry.prep.sha256,
                  taskId, remote.id, remote.url, 'success', null, id, entry.item.item_id,
                );
                continue;
              }
              if (remote.status === 'expired' || remote.status === 'deleted') {
                updateItemStmt.run(
                  entry.prep.name, entry.prep.relativePath, entry.prep.size, entry.prep.contentType, entry.prep.sha256,
                  taskId, remote.id, null, 'failed', '云端记录已过期或已删除', id, entry.item.item_id,
                );
                continue;
              }
              pendingByFileId.set(remote.id, { ...entry, remoteFileId: remote.id });
            }

            const refreshedSignature = new Set();
            while (pendingByFileId.size) {
              keepAlive();
              const fileIds = [...pendingByFileId.keys()].slice(0, MAX_CONCURRENCY);
              let allocation;
              try {
                allocation = await apiClient.request(`/tasks/${taskId}/upload-leases`, {
                  method: 'POST',
                  body: { fileIds, runId, demand: fileIds.length },
                  signal: abort.signal,
                });
              } catch (error) {
                if (error.code === 'RATE_LIMITED') {
                  await delay(error.retryAfterMs || 2000, undefined, { signal: abort.signal });
                  continue;
                }
                throw error;
              }

              for (const entry of allocation.unavailable || []) {
                const target = pendingByFileId.get(entry.fileId);
                if (!target) continue;
                if (entry.file?.status === 'success' && entry.file.url) {
                  updateItemStmt.run(
                    target.prep.name, target.prep.relativePath, target.prep.size, target.prep.contentType, target.prep.sha256,
                    taskId, entry.fileId, entry.file.url, 'success', null, id, target.item.item_id,
                  );
                } else {
                  updateItemStmt.run(
                    target.prep.name, target.prep.relativePath, target.prep.size, target.prep.contentType, target.prep.sha256,
                    taskId, entry.fileId, null, 'failed', '云端文件当前不可上传', id, target.item.item_id,
                  );
                }
                pendingByFileId.delete(entry.fileId);
              }

              const grants = allocation.grants || [];
              if (!grants.length) {
                if (pendingByFileId.size) await delay(1000, undefined, { signal: abort.signal });
                continue;
              }

              await Promise.all(grants.map(async grant => {
                const entry = pendingByFileId.get(grant.fileId);
                if (!entry) return;
                try {
                  const targetUrl = validateTarget(grant.uploadUrl, grant.fileId, apiClient.origin, apiClient.uploadHost);
                  const headers = uploadHeaders({ size: entry.prep.size, temporaryPack: false }, targetUrl, grant.headers);
                  let needReleaseForRefresh = false;
                  for (let attempt = 0; ; attempt++) {
                    try {
                      await putObject(fetcher, {
                        target: targetUrl,
                        headers,
                        bytes: entry.prep.bytes,
                        expiresAt: grant.expiresAt,
                        signal: abort.signal,
                      });
                      break;
                    } catch (error) {
                      if (abort.signal.aborted) throw error;
                      if (error.code === 'SIGNATURE_EXPIRED' && !refreshedSignature.has(grant.fileId)) {
                        refreshedSignature.add(grant.fileId);
                        needReleaseForRefresh = true;
                        break;
                      }
                      if (!error.retryable || attempt >= 2) throw error;
                      await delay(error.retryAfterMs || 400 * (2 ** attempt), undefined, { signal: abort.signal });
                    }
                  }
                  if (needReleaseForRefresh) {
                    await apiClient.request(`/files/${grant.fileId}/release`, {
                      method: 'POST',
                      body: { leaseId: grant.leaseId },
                      signal: abort.signal,
                    }).catch(() => {});
                    return;
                  }
                  const completed = await apiClient.request(`/files/${grant.fileId}/complete`, {
                    method: 'POST',
                    body: { leaseId: grant.leaseId },
                    signal: abort.signal,
                  });
                  const confirmedUrl = completed.file?.url;
                  if (!confirmedUrl) throw Error('服务端未返回公开图片链接');
                  updateItemStmt.run(
                    entry.prep.name, entry.prep.relativePath, entry.prep.size, entry.prep.contentType, entry.prep.sha256,
                    taskId, grant.fileId, confirmedUrl, 'success', null, id, entry.item.item_id,
                  );
                  pendingByFileId.delete(grant.fileId);
                } catch (error) {
                  if (abort.signal.aborted) return;
                  const message = String(error.message || error).slice(0, 400);
                  await apiClient.request(`/files/${grant.fileId}/fail`, {
                    method: 'POST',
                    body: { leaseId: grant.leaseId, error: message },
                  }).catch(() => {});
                  updateItemStmt.run(
                    entry.prep.name, entry.prep.relativePath, entry.prep.size, entry.prep.contentType, entry.prep.sha256,
                    taskId, grant.fileId, null, 'failed', message, id, entry.item.item_id,
                  );
                  pendingByFileId.delete(grant.fileId);
                }
              }));
              db.prepare('UPDATE upload_jobs SET updated_at=? WHERE id=? AND token=?').run(Date.now(), id, claim);
            }
          }
        } finally {
          const stoppedRun = activeRunId;
          activeRunId = null;
          if (stoppedRun) {
            await apiClient.request('/uploads/activity', {
              method: 'POST',
              body: { active: false, runId: stoppedRun },
              timeoutMs: 3000,
            }).catch(() => {});
          }
        }
      }

      keepAlive();
      const summary = db.prepare(`SELECT
        SUM(CASE WHEN status='success' THEN 1 ELSE 0 END) AS ok,
        SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS bad
        FROM upload_items WHERE job_id=?`).get(id);
      const finalStatus = Number(summary.bad || 0) === 0
        ? 'completed'
        : Number(summary.ok || 0) > 0
          ? 'partial'
          : 'failed';
      const now = Date.now();
      db.prepare(`UPDATE upload_jobs SET status=?, finished_at=?, updated_at=?, token=NULL, pid=NULL,
        error=CASE WHEN ?='completed' THEN NULL ELSE error END WHERE id=? AND token=?`)
        .run(finalStatus, now, now, finalStatus, id, claim);
    } catch (error) {
      const now = Date.now();
      const message = String(error?.message || error).slice(0, 800);
      db.prepare(`UPDATE upload_jobs SET
        status=CASE WHEN status='pausing' THEN 'paused' WHEN status='cancelling' THEN 'cancelled' ELSE 'failed' END,
        error=CASE WHEN status IN ('pausing','cancelling') THEN NULL ELSE ? END,
        finished_at=CASE WHEN status='cancelling' THEN ? ELSE finished_at END,
        updated_at=?, token=NULL, pid=NULL
        WHERE id=? AND token=?`).run(message, now, now, id, claim);
    } finally {
      clearInterval(timer);
      lock.close();
    }
  }

  return {
    scanSources,
    createJob,
    listJobs,
    getJob,
    controlJob,
    runWorker,
    close: () => db.close(),
  };
}

function createDeterministicUuid(seed) {
  const bytes = createHash('sha256').update(seed).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

module.exports = { openGeneralUploads, scanSources, createDeterministicUuid };
