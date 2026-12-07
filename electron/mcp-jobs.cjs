'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { loadHandoff, prepareRows, publishResults, deliveryPaths, imageUrl } = require('./mcp-handoff.cjs');

const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
function requireId(value) {
  if (typeof value !== 'string' || !uuid.test(value)) throw Error('请提供登记的 UUID');
  return value.toLowerCase();
}

function processExists(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

// This separate database stays locked until the worker exits. Windows releases
// the lock on a crash, and a sleeping but live worker cannot lose it to a poller.
function workerLock(dataRoot, id) {
  const folder = path.join(dataRoot, 'jobs', id);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(path.join(folder, 'worker-lock.sqlite3'));
  try { lock.exec('BEGIN EXCLUSIVE'); return lock; }
  catch (error) {
    lock.close();
    if (error.errcode === 5 || error.errcode === 6) return null;
    throw error;
  }
}

function openJobs({ dataRoot, config, launch, transferMissing, verifyLink }) {
  fs.mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(dataRoot, 'uploads.sqlite3'));
  db.exec(`PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS jobs(
      id TEXT PRIMARY KEY, batch_id TEXT NOT NULL UNIQUE, digest TEXT NOT NULL, directory TEXT NOT NULL,
      input TEXT NOT NULL, total INTEGER NOT NULL, prepared TEXT, inherited INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL, token TEXT, pid INTEGER, heartbeat INTEGER, created INTEGER NOT NULL,
      finished INTEGER, error TEXT, error_code TEXT, retryable INTEGER
    );
    CREATE TABLE IF NOT EXISTS requests(request_id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id));
    CREATE TABLE IF NOT EXISTS receipts(
      job_id TEXT NOT NULL REFERENCES jobs(id), row_id TEXT NOT NULL, url TEXT NOT NULL,
      PRIMARY KEY(job_id,row_id)
    );`);

  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = work(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function status(id) {
    const row = db.prepare(`SELECT id AS upload_id,batch_id,status,total AS image_count,
      inherited AS reused_count,(SELECT count(*) FROM receipts WHERE job_id=id) AS uploaded_count,
      error,error_code,retryable,directory,created,finished FROM jobs WHERE id=?`).get(id);
    if (!row) throw Error('找不到本机云图补传任务');
    const { directory, created, finished, ...result } = row;
    const done = result.status === 'completed';
    return { ...result, retryable: result.retryable === 1, confirmed_count: result.reused_count + result.uploaded_count,
      ready_to_fill: done, created_at: new Date(created).toISOString(),
      completed_at: finished ? new Date(finished).toISOString() : null,
      ...(done ? deliveryPaths(directory, id) : { manifest_path: null, workbook_path: null }) };
  }
  function wake(id) {
    const token = transaction(() => {
      const row = db.prepare('SELECT status,pid,heartbeat FROM jobs WHERE id=?').get(id);
      if (!row) throw Error('找不到本机云图补传任务');
      const age = Date.now() - (row.heartbeat ?? 0);
      const dead = (row.status === 'starting' && age > 20000) ||
        (['running', 'pausing'].includes(row.status) && (!processExists(row.pid) || age > 300000));
      if (dead) {
        const available = workerLock(dataRoot, id);
        if (!available) return null;
        available.close();
      }
      if (row.status === 'pausing' && dead) {
        db.prepare("UPDATE jobs SET status='paused',token=NULL,pid=NULL WHERE id=?").run(id);
        return null;
      }
      if (row.status !== 'queued' && !dead) return null;
      const value = randomUUID();
      db.prepare("UPDATE jobs SET status='starting',token=?,pid=NULL,heartbeat=? WHERE id=?").run(value, Date.now(), id);
      return value;
    });
    if (token) {
      const failed = () => db.prepare(`UPDATE jobs SET status='failed',token=NULL,error='无法启动本机上传进程',
        error_code='WORKER_START',retryable=1 WHERE id=? AND token=? AND status='starting'`).run(id, token);
      try { launch(id, token, failed); } catch { failed(); }
    }
  }
  async function submit(manifestPath, requestId) {
    const key = requireId(requestId);
    const input = await loadHandoff(manifestPath, config.apiBase);
    const json = JSON.stringify(input);
    const digest = createHash('sha256').update(json).digest('hex');
    const id = transaction(() => {
      const original = db.prepare('SELECT job_id FROM requests WHERE request_id=?').get(key);
      const job = db.prepare('SELECT id,digest,status FROM jobs WHERE batch_id=?').get(input.batch_id);
      if (original && original.job_id !== job?.id) throw Error('request_id 已用于另一批任务');
      if (job && job.digest !== digest) throw Error('该批已登记的成品或链接发生变化，请核对原交接清单');
      const id = job?.id ?? randomUUID();
      if (!job) db.prepare(`INSERT INTO jobs(id,batch_id,digest,directory,input,total,status,created)
        VALUES(?,?,?,?,?,?,'queued',?)`).run(id, input.batch_id, digest, input.directory, json, input.rows.length, Date.now());
      if (!original) db.prepare('INSERT INTO requests VALUES(?,?)').run(key, id);
      if (job?.status === 'failed')
        db.prepare("UPDATE jobs SET status='queued',error=NULL,error_code=NULL,retryable=NULL WHERE id=?").run(id);
      return id;
    });
    wake(id);
    return status(id);
  }
  function get(uploadId, requestId) {
    if (!!uploadId === !!requestId) throw Error('请提供一个 upload_id 或 request_id');
    const id = uploadId ? requireId(uploadId) :
      db.prepare('SELECT job_id FROM requests WHERE request_id=?').get(requireId(requestId))?.job_id;
    if (!id) throw Error('找不到此请求登记的本机云图任务');
    wake(id);
    return status(id);
  }
  function control(uploadId, action) {
    const id = requireId(uploadId);
    if (action === 'pause') {
      db.prepare(`UPDATE jobs SET status=CASE WHEN status='running' THEN 'pausing' ELSE 'paused' END
        WHERE id=? AND status IN ('starting','queued','running','failed')`).run(id);
    } else if (action === 'resume') {
      db.prepare("UPDATE jobs SET status='queued',error=NULL,error_code=NULL,retryable=NULL WHERE id=? AND status='paused'").run(id);
    } else throw Error('未知的补传控制操作');
    return get(id);
  }

  async function run(uploadId, claim) {
    const id = requireId(uploadId);
    const lock = workerLock(dataRoot, id);
    if (!lock) return;
    try {
      const acquired = db.prepare(`UPDATE jobs SET status='running',pid=?,heartbeat=?
        WHERE id=? AND token=? AND status='starting'`).run(process.pid, Date.now(), id, claim);
      if (!acquired.changes) { lock.close(); return; }
    } catch (error) { lock.close(); throw error; }
    const abort = new AbortController();
    function keepAlive() {
      if (!db.prepare("UPDATE jobs SET heartbeat=? WHERE id=? AND token=? AND status='running'").run(Date.now(), id, claim).changes)
        abort.abort(Error('上传已暂停或移交'));
      abort.signal.throwIfAborted();
    }
    const timer = setInterval(() => { try { keepAlive(); } catch (error) { abort.abort(error); } }, 800);
    try {
      const job = db.prepare('SELECT * FROM jobs WHERE id=?').get(id);
      const input = JSON.parse(job.input);
      let rows;
      if (job.prepared) rows = JSON.parse(job.prepared);
      else {
        rows = await prepareRows(input.rows, verifyLink, abort.signal);
        keepAlive();
        db.prepare('UPDATE jobs SET prepared=?,inherited=? WHERE id=? AND token=?')
          .run(JSON.stringify(rows), rows.filter(row => row.url).length, id, claim);
      }
      const missing = rows.filter(row => !row.url);
      const missingIds = new Set(missing.map(row => row.id));
      const receipts = new Map(db.prepare('SELECT row_id,url FROM receipts WHERE job_id=?').all(id).map(r => [r.row_id, r.url]));
      if (receipts.size < missing.length) {
        const jobDir = path.join(dataRoot, 'jobs', id);
        fs.mkdirSync(jobDir, { recursive: true, mode: 0o700 });
        await transferMissing({ dataRoot, jobDir, clientTaskId: id, batchId: job.batch_id,
          items: missing, config: { ...config, sourceRoot: input.output_root }, signal: abort.signal,
          onConfirmed(rowId, value) {
            if (!missingIds.has(rowId)) throw Error('云图回执含未登记图位');
            const url = imageUrl(value, config.apiBase);
            if (receipts.has(rowId) && receipts.get(rowId) !== url) throw Error('同一图位收到冲突的确认链接');
            const wrote = db.prepare(`INSERT INTO receipts(job_id,row_id,url)
              SELECT id,?,? FROM jobs WHERE id=? AND token=? AND status IN ('running','pausing')
              ON CONFLICT(job_id,row_id) DO UPDATE SET url=excluded.url WHERE url=excluded.url`).run(rowId, url, id, claim);
            if (!wrote.changes) throw Error('云图任务归属或链接已改变');
            receipts.set(rowId, url);
          } });
      }
      keepAlive();
      await publishResults(job, rows, receipts);
      keepAlive();
      db.prepare("UPDATE jobs SET status='completed',finished=?,token=NULL,pid=NULL WHERE id=? AND token=?")
        .run(Date.now(), id, claim);
    } catch (error) {
      const message = String(error.message || error).slice(0, 800);
      db.prepare(`UPDATE jobs SET status=CASE WHEN status='pausing' THEN 'paused' ELSE 'failed' END,
        error=CASE WHEN status='pausing' THEN NULL ELSE ? END,error_code=?,retryable=?,token=NULL,pid=NULL
        WHERE id=? AND token=?`).run(message, error.code || 'HANDOFF_OR_TRANSFER', Number(error.retryable === true), id, claim);
    } finally { clearInterval(timer); lock.close(); }
  }
  return { submit, get, control, run, close: () => db.close() };
}

module.exports = { openJobs };
