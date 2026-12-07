'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {createHash, randomBytes, randomUUID} = require('node:crypto');
const {DatabaseSync} = require('node:sqlite');
const {setTimeout: delay} = require('node:timers/promises');
const {validateUploadTarget} = require('./security.cjs');
const {uploadHeaders} = require('./native-upload.cjs');
const {storageFailure, transferDeadline} = require('./upload-policy.mjs');
const defaults = require('../server.json');

const GROUP = 'mockup-carousel';
const OWNER = 'mockup-psd';
const WIDTH = 2;
const MAX_IMAGE = 50 * 1024 * 1024;
const IMAGE_TYPES = {'.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.png':'image/png', '.webp':'image/webp'};
const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const HEX = /^[a-f\d]{64}$/;

function failure(code, message, retryable = false, status) {
  return Object.assign(new Error(message), {code, retryable, status});
}
function cancelled(signal) {
  if (signal?.aborted) throw failure('TRANSFER_CANCELLED', '补传已暂停，可以继续当前任务', true);
}
function invalid(message) { throw failure('INVALID_TRANSFER', message); }
function protocol(message) { throw failure('REMOTE_PROTOCOL_ERROR', message); }
function inside(root, filename) {
  const rel = path.relative(root, filename);
  return !!rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}
function directory(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) invalid('本地任务缺少已授权的绝对目录');
  const full = path.resolve(value);
  const canonical = fs.realpathSync.native(full);
  if (path.relative(full, canonical) || !fs.lstatSync(full).isDirectory()) invalid('任务目录已移动或包含重定向');
  return canonical;
}
function privateDb(file) {
  const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0), 0o600);
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) invalid('本地传输记录不是独立的普通文件');
  } finally { fs.closeSync(fd); }
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout=5000');
  return db;
}

function normalize(items, sourceRoot) {
  const table = new Map();
  for (const item of items) {
    if (!item || typeof item.id !== 'string' || !/^[1-9]\d*$/.test(item.id) ||
        !Number.isSafeInteger(Number(item.id)) || table.has(item.id) || typeof item.sku !== 'string' ||
        !item.sku || !Number.isSafeInteger(item.slot) || item.slot < 1 ||
        !Number.isSafeInteger(item.size) || item.size < 1 || item.size > MAX_IMAGE || !HEX.test(item.sha256)) {
      invalid('缺图清单的序号、图位、大小或 SHA-256 无效');
    }
    const rel = item.relative_path;
    if (typeof rel !== 'string' || rel !== rel.trim() || rel.length > 1024 || path.win32.isAbsolute(rel) ||
        /[\\:\u0000-\u001f]/.test(rel) || rel.split('/').some(part => !part || part === '.' || part === '..')) {
      invalid('缺图清单的相对路径无效');
    }
    const local = item.local_path;
    if (typeof local !== 'string' || !path.isAbsolute(local) || !inside(sourceRoot, path.resolve(local))) {
      throw failure('SOURCE_OUTSIDE_ROOT', '图片不在该任务已授权的输出目录内');
    }
    const type = IMAGE_TYPES[path.extname(rel).toLowerCase()];
    if (!type || type !== IMAGE_TYPES[path.extname(local).toLowerCase()]) invalid('清单图片的格式与本地文件不一致');
    table.set(item.id, {...item, local_path:path.resolve(local), contentType:type, name:path.posix.basename(rel)});
  }
  return table;
}

// The PUT uses these exact verified bytes. Reopening the pathname to upload would let
// an editor replace the file between verification and transmission.
async function verifiedBytes(item, root, signal) {
  const changed = () => failure('SOURCE_CHANGED', '源图片尺寸或 SHA-256 已变化：' + item.relative_path);
  let file;
  try {
    cancelled(signal);
    const real = await fs.promises.realpath(item.local_path);
    if (!inside(root, real) || path.relative(item.local_path, real)) {
      throw failure('SOURCE_OUTSIDE_ROOT', '源图片路径已重定向：' + item.relative_path);
    }
    const before = await fs.promises.lstat(real, {bigint:true});
    if (!before.isFile() || before.size !== BigInt(item.size)) throw changed();
    file = await fs.promises.open(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const opened = await file.stat({bigint:true});
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) throw changed();
    const bytes = Buffer.allocUnsafe(item.size);
    for (let offset = 0; offset < bytes.length;) {
      cancelled(signal);
      const {bytesRead} = await file.read(bytes, offset, Math.min(1024 * 1024, bytes.length - offset), offset);
      if (!bytesRead) throw changed();
      offset += bytesRead;
    }
    const current = await fs.promises.lstat(item.local_path, {bigint:true});
    if (path.relative(real, await fs.promises.realpath(item.local_path)) || opened.ino !== current.ino ||
        opened.dev !== current.dev || current.size !== opened.size || createHash('sha256').update(bytes).digest('hex') !== item.sha256) throw changed();
    return bytes;
  } catch (error) {
    if (typeof error.retryable === 'boolean') throw error;
    throw failure('SOURCE_UNAVAILABLE', '无法读取已登记的源图片：' + item.relative_path);
  } finally { if (file) await file.close(); }
}

const loopback = url => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
function serviceOrigin(value) {
  const url = new URL(value);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback(url))) ||
      url.username || url.password || url.hash || url.search || url.pathname !== '/') invalid('云图服务地址无效');
  return url.origin;
}
function targetFor(grant, fileId, cfg) {
  try {
    const url = new URL(grant.uploadUrl);
    if (url.protocol === 'http:' && loopback(url) && new URL(cfg.origin).protocol === 'http:') {
      if (url.host !== cfg.uploadHost || url.username || url.password || url.hash) throw Error();
    } else {
      validateUploadTarget(grant.uploadUrl, cfg.uploadHost);
    }
    if (!HEX.test(url.searchParams.get('X-Amz-Signature') || '') ||
        !url.searchParams.get('X-Amz-SignedHeaders')?.split(';').includes('host') ||
        !url.pathname.endsWith('/images/' + fileId)) throw Error();
    return url;
  } catch { throw failure('UNTRUSTED_UPLOAD_TARGET', '云图返回的签名上传地址与本机配置不符'); }
}

async function jsonRequest(cfg, deviceId, route, body, token, signal, ms = 15000) {
  cancelled(signal);
  const timeout = AbortSignal.timeout(ms);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await cfg.fetch(cfg.origin + '/api' + route, {
      method:'POST', redirect:'error', signal:stop, body:JSON.stringify(body),
      headers:{'Content-Type':'application/json', 'X-Device-Id':deviceId, ...(token ? {Authorization:'Bearer ' + token} : {})},
    });
    const data = await response.json().catch(() => null);
    cancelled(signal);
    if (timeout.aborted) throw failure('NETWORK_ERROR', '读取云图响应超时', true);
    if (!response.ok) {
      const status = response.status;
      const denied = status === 401 || status === 403 || route === '/mockup-entry' && status === 404;
      const transient = status === 408 || status === 429 || status >= 500;
      const code = denied ? 'AUTH_REQUIRED' : status === 429 ? 'RATE_LIMITED' : transient ? 'NETWORK_ERROR' : 'REMOTE_REJECTED';
      const error = failure(code, typeof data?.error === 'string' ? data.error : '云图返回 HTTP ' + status, transient, status);
      error.retryAfterMs = Math.min(30000, Math.max(500, (Number(response.headers.get('retry-after')) || 2) * 1000));
      throw error;
    }
    if (!data || typeof data !== 'object') protocol('云图响应格式无效');
    return data;
  } catch (error) {
    cancelled(signal);
    if (typeof error.retryable === 'boolean') throw error;
    throw failure('NETWORK_ERROR', timeout.aborted ? '连接云图服务超时' : '无法连接云图服务', true);
  }
}

function deviceClient(db, cfg) {
  db.exec(`CREATE TABLE IF NOT EXISTS devices(origin TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, proof TEXT NOT NULL,
    token TEXT NOT NULL DEFAULT '', validUntil INTEGER NOT NULL DEFAULT 0, loginUntil INTEGER NOT NULL DEFAULT 0)`);
  db.prepare('INSERT OR IGNORE INTO devices(origin,id,proof) VALUES(?,?,?)')
    .run(cfg.origin, 'mcp-' + randomUUID(), randomBytes(32).toString('hex'));
  const read = db.prepare('SELECT * FROM devices WHERE origin=?');
  const {id, proof} = read.get(cfg.origin);
  if (!id.startsWith('mcp-') || !UUID.test(id.slice(4)) || !HEX.test(proof)) invalid('MCP 设备凭据损坏，无法恢复原设备');

  async function token(signal) {
    for (;;) {
      cancelled(signal);
      const saved = read.get(cfg.origin), now = Date.now();
      if (saved.token && saved.validUntil > now) return saved.token;
      // Cross-process enrollment shares one proof and one short-lived session.
      const claim = now + 20000;
      if (!db.prepare('UPDATE devices SET loginUntil=? WHERE origin=? AND loginUntil<=? AND validUntil<=?')
        .run(claim, cfg.origin, now, now).changes) {
        await delay(120, undefined, {signal});
        continue;
      }
      try {
        const session = await jsonRequest(cfg, id, '/mockup-entry', {deviceId:id, deviceProof:proof}, '', signal);
        if (!session.token || session.user?.id !== OWNER || !session.user.permissions?.upload ||
            !session.groups?.some(group => group.id === GROUP && group.status === 'active' && group.permissions?.upload)) {
          throw failure('AUTH_REQUIRED', '云图设备会话缺少套图上传权限');
        }
        db.prepare('UPDATE devices SET token=?, validUntil=? WHERE origin=?').run(session.token, now + 23 * 3600000, cfg.origin);
        return session.token;
      } finally {
        db.prepare('UPDATE devices SET loginUntil=0 WHERE origin=? AND loginUntil=?').run(cfg.origin, claim);
      }
    }
  }
  async function api(route, body, signal) {
    let refreshed = false;
    for (let attempt = 0;; attempt++) {
      const current = await token(signal);
      try { return await jsonRequest(cfg, id, route, body, current, signal); }
      catch (error) {
        if (error.status === 401 && !refreshed) {
          refreshed = true;
          db.prepare("UPDATE devices SET token='',validUntil=0 WHERE origin=? AND token=?").run(cfg.origin, current);
          continue;
        }
        if (!error.retryable || error.code === 'RATE_LIMITED' || attempt >= 2) throw error;
        await delay(350 * 2 ** attempt, undefined, {signal});
      }
    }
  }
  async function stop(runId, signal, bestEffort = false) {
    const body = {active:false, runId};
    if (!bestEffort) return api('/uploads/activity', body, signal);
    const cached = read.get(cfg.origin).token;
    if (!cached) return;
    await jsonRequest(cfg, id, '/uploads/activity', body, cached, undefined, 3000);
  }
  return {id, api, stop};
}

async function put(cfg, grant, item, fileId, bytes, signal) {
  const target = targetFor(grant, fileId, cfg);
  let headers;
  try { headers = uploadHeaders(item, target, grant.headers); }
  catch { throw failure('UNTRUSTED_UPLOAD_TARGET', '签名上传请求头无效'); }
  if (headers['content-type'] !== item.contentType) protocol('签名上传格式与源图片不一致');
  const remaining = transferDeadline(bytes.length, grant.expiresAt) - Date.now();
  if (remaining <= 0) throw failure('SIGNATURE_EXPIRED', '本次上传授权已过期', true);
  const timeout = AbortSignal.timeout(remaining);
  try {
    const response = await cfg.fetch(target, {method:'PUT', redirect:'error', headers, body:bytes,
      signal:signal ? AbortSignal.any([signal, timeout]) : timeout});
    if (!response.ok) {
      let message = '';
      for await (const chunk of response.body || []) {
        message += Buffer.from(chunk.subarray(0, 8192 - message.length)).toString();
        if (message.length >= 8192) break;
      }
      const storage = storageFailure(response.status, message, response.headers.get('retry-after'));
      const error = failure(storage.kind === 'signature-expired' ? 'SIGNATURE_EXPIRED' : storage.kind === 'auth' ? 'STORAGE_AUTH' : 'STORAGE_ERROR',
        storage.message, storage.retryable || storage.kind === 'signature-expired', response.status);
      if (storage.retryAfter) error.retryAfterMs = Math.min(30000, storage.retryAfter * 1000);
      throw error;
    }
    await response.body?.cancel();
  } catch (error) {
    cancelled(signal);
    if (typeof error.retryable === 'boolean') throw error;
    throw failure('NETWORK_ERROR', timeout.aborted ? '图片上传超时' : '存储连接中断', true);
  }
}

async function runTransfer({job, client, cfg, table, clientTaskId, batchId, sourceRoot, onConfirmed, signal}) {
  const saved = job.prepare('SELECT * FROM binding').get();
  let taskId = saved.taskId;
  if (!taskId) {
    const {task} = await client.api('/tasks', {groupId:GROUP, clientTaskId, name:('缺图补传 ' + batchId).slice(0, 200),
      sourceClient:'mockup', expectedImages:table.size}, signal);
    if (task?.sourceClient !== 'mockup' || task.groupId !== GROUP || task.userId !== OWNER || !HEX.test(task.id)) {
      protocol('云图任务与本地补传记录不一致');
    }
    taskId = task.id;
    job.prepare('UPDATE binding SET taskId=?').run(taskId);
  }
  const taskRoute = '/tasks/' + taskId;
  const notified = new Set();
  const receipt = job.prepare('SELECT * FROM receipts WHERE itemId=?');
  const forget = job.prepare('DELETE FROM receipts WHERE itemId=?');
  const remember = job.prepare('INSERT OR REPLACE INTO receipts(itemId,fileId,leaseId) VALUES(?,?,?)');

  function checkFile(item, file, fileId) {
    if (!item || !file || !UUID.test(file.id) || fileId && file.id !== fileId || file.taskId !== taskId ||
        file.groupId !== GROUP || file.clientId !== item.id || file.sha256 !== item.sha256 ||
        file.relativePath !== item.relative_path || file.size !== item.size || file.contentType !== item.contentType) {
      protocol('云图图片记录与已登记的原始清单不一致');
    }
    if (file.status === 'success') {
      if (file.url !== cfg.origin + '/img/' + file.id) protocol('云图返回的图片链接与确认记录不符');
      if (!notified.has(item.id)) {
        onConfirmed(item.id, file.url);
        notified.add(item.id);
      }
      forget.run(item.id);
      return true;
    }
    if (file.status === 'expired' || file.status === 'deleted') throw failure('REMOTE_FILE_UNAVAILABLE', '该任务的云端图片已失效：' + item.relative_path);
    if (!['pending', 'uploading', 'failed'].includes(file.status)) protocol('云图返回未知的图片状态');
    return false;
  }
  async function confirm(item, fileId, leaseId, probe) {
    let result;
    try { result = await client.api('/files/' + fileId + '/complete', {leaseId}, signal); }
    catch (error) {
      if (error.status !== 409) throw error;
      if (probe) return false;
      throw failure('CONFIRMATION_PENDING', item.relative_path + '：' + error.message, true, 409);
    }
    if (!checkFile(item, result.file, fileId)) protocol('云图尚未确认源图片');
    return true;
  }

  // A crash may occur just after a PUT or just after the server commits completion.
  // Try the saved lease before retiring the old run, even if its process never stopped.
  for (const row of job.prepare('SELECT * FROM receipts').all()) {
    await confirm(table.get(row.itemId), row.fileId, row.leaseId, true);
  }
  if (saved.runId) await client.stop(saved.runId, signal);
  const runId = randomUUID();
  job.prepare('UPDATE binding SET runId=?').run(runId);
  try {
    await client.api('/uploads/activity', {active:true, runId, demand:Math.min(WIDTH, table.size)}, signal);
    const all = [...table.values()];
    for (let start = 0; start < all.length; start += 100) {
      const page = all.slice(start, start + 100);
      const registered = await client.api(taskRoute + '/files', {files:page.map(item => ({
        clientId:item.id, name:item.name, relativePath:item.relative_path, size:item.size, sha256:item.sha256, contentType:item.contentType,
      }))}, signal);
      if (!Array.isArray(registered.files) || registered.files.length !== page.length) protocol('云图文件登记结果不完整');
      const byClient = new Map(registered.files.map(file => [file.clientId, file]));
      const pending = new Map();
      for (const item of page) {
        const file = byClient.get(item.id);
        if (!checkFile(item, file)) pending.set(file.id, item);
      }
      const refreshed = new Set();
      while (pending.size) {
        cancelled(signal);
        const fileIds = [...pending.keys()].slice(0, WIDTH);
        let allocation;
        try { allocation = await client.api(taskRoute + '/upload-leases', {fileIds, runId, demand:fileIds.length}, signal); }
        catch (error) {
          if (error.code !== 'RATE_LIMITED') throw error;
          await delay(error.retryAfterMs, undefined, {signal});
          continue;
        }
        if (!Array.isArray(allocation.grants) || !Array.isArray(allocation.unavailable)) protocol('云图上传名额响应无效');
        for (const {fileId, file} of allocation.unavailable) {
          if (!fileIds.includes(fileId) || !checkFile(pending.get(fileId), file, fileId)) protocol('云图未能分配已登记图片');
          pending.delete(fileId);
        }
        if (!allocation.grants.length) {
          if (pending.size) await delay(1200, undefined, {signal});
          continue;
        }
        const assigned = new Set();
        for (const grant of allocation.grants) {
          if (!fileIds.includes(grant.fileId) || !pending.has(grant.fileId) || assigned.has(grant.fileId) ||
              typeof grant.leaseId !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/.test(grant.leaseId) ||
              !Number.isFinite(Date.parse(grant.expiresAt))) protocol('云图授予了无效的上传租约');
          assigned.add(grant.fileId);
        }
        const transfers = await Promise.allSettled(allocation.grants.map(async grant => {
          const {fileId, leaseId} = grant, item = pending.get(fileId);
          const prior = receipt.get(item.id);
          if (prior && prior.fileId !== fileId) protocol('图片的云端标识已改变');
          remember.run(item.id, fileId, leaseId);
          if (prior && await confirm(item, fileId, leaseId, true)) { pending.delete(fileId); return; }
          const bytes = await verifiedBytes(item, sourceRoot, signal);
          for (let attempt = 0;; attempt++) {
            try { await put(cfg, grant, item, fileId, bytes, signal); break; }
            catch (error) {
              cancelled(signal);
              if (error.code === 'SIGNATURE_EXPIRED') {
                if (refreshed.has(fileId)) throw error;
                refreshed.add(fileId);
                await client.api('/files/' + fileId + '/release', {leaseId}, signal);
                return;
              }
              if (!error.retryable) throw error;
              if (await confirm(item, fileId, leaseId, true)) { pending.delete(fileId); return; }
              if (attempt >= 2) throw error;
              await delay(error.retryAfterMs || 350 * 2 ** attempt, undefined, {signal});
            }
          }
          await confirm(item, fileId, leaseId, false);
          pending.delete(fileId);
        }));
        for (const result of transfers) if (result.status === 'rejected') throw result.reason;
      }
    }
    if (notified.size !== table.size) protocol('云图确认数量与缺图清单不一致');
    return {taskId};
  } finally {
    // Leaving the previous run in the journal makes a failed stop recoverable.
    try { await client.stop(runId, undefined, true); job.prepare('UPDATE binding SET runId=NULL WHERE runId=?').run(runId); } catch {}
  }
}

async function transferMissing({dataRoot, jobDir, clientTaskId, batchId, items, onConfirmed, signal, config = {}}) {
  cancelled(signal);
  if (!Array.isArray(items) || !UUID.test(clientTaskId) || !batchId || typeof onConfirmed !== 'function') invalid('补传任务参数无效');
  if (!items.length) return {taskId:null};
  const cfg = {...defaults, ...config, fetch:config.fetch || globalThis.fetch};
  cfg.origin = serviceOrigin(cfg.apiBase);
  const local = directory(dataRoot), jobRoot = directory(jobDir), sourceRoot = directory(cfg.sourceRoot);
  if (!inside(local, jobRoot)) invalid('传输记录必须位于本机 MCP 数据目录内');
  const table = normalize(items, sourceRoot);
  const vault = privateDb(path.join(local, 'mcp-device.sqlite3'));
  let job;
  try {
    const client = deviceClient(vault, cfg);
    const binding = createHash('sha256').update(JSON.stringify([cfg.origin, client.id, clientTaskId, batchId, sourceRoot]));
    for (const i of [...table.values()].sort((a, b) => Number(a.id) - Number(b.id))) {
      binding.update(JSON.stringify([i.id, i.sku, i.slot, i.relative_path, i.local_path, i.size, i.sha256]));
    }
    const fingerprint = binding.digest('hex');
    job = privateDb(path.join(jobRoot, 'transfer.sqlite3'));
    job.exec(`CREATE TABLE IF NOT EXISTS binding(singleton INTEGER PRIMARY KEY CHECK(singleton=1), fingerprint TEXT NOT NULL, taskId TEXT, runId TEXT);
      CREATE TABLE IF NOT EXISTS receipts(itemId TEXT PRIMARY KEY, fileId TEXT NOT NULL, leaseId TEXT NOT NULL)`);
    job.prepare('INSERT OR IGNORE INTO binding(singleton,fingerprint) VALUES(1,?)').run(fingerprint);
    if (job.prepare('SELECT fingerprint FROM binding').get().fingerprint !== fingerprint) {
      throw failure('TRANSFER_CONFLICT', '该补传任务的设备、来源或缺图清单已改变');
    }
    return await runTransfer({job, client, cfg, table, clientTaskId, batchId, sourceRoot, onConfirmed, signal});
  } catch (error) {
    cancelled(signal);
    throw error;
  } finally { job?.close(); vault.close(); }
}

module.exports = {transferMissing};
