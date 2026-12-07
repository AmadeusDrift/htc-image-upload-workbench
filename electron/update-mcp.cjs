'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const {DatabaseSync} = require('node:sqlite');
const {setTimeout: delay} = require('node:timers/promises');

const installing = () => Error('正在安装云图更新，请在更新结束后重新连接 MCP');
const active = () => Error('云图 MCP 正在处理任务，结束后可以安装更新');
const inert = {run: operation => operation(), launchWorker: (_key, spawn) => spawn(), close() {}};
function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

// All custom MCP data roots that use the same EXE share this gate. Another
// installation (or a standalone Node runtime) cannot block this installation.
function openRegistry({version, executable = process.execPath, stateRoot, pid = process.pid, isAlive = alive}) {
  const scope = createHash('sha256').update(fs.realpathSync.native(executable).toLowerCase()).digest('hex');
  const dir = stateRoot ?? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'YuntuWorkbench', 'runtime');
  fs.mkdirSync(dir, {recursive:true, mode:0o700});
  const db = new DatabaseSync(path.join(dir, scope + '.sqlite3'));
  try { db.exec(`PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS peers(id TEXT PRIMARY KEY,pid INTEGER NOT NULL,busy INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS reservation(singleton INTEGER PRIMARY KEY CHECK(singleton=1),id TEXT NOT NULL,
      pid INTEGER NOT NULL,version TEXT NOT NULL,handoffUntil INTEGER NOT NULL DEFAULT 0)`); }
  catch (error) { db.close(); throw error; }
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function fence() {
    const row = db.prepare('SELECT * FROM reservation').get();
    if (!row) return null;
    // A freshly installed build clears its predecessor's handoff immediately.
    // An installer that disappears after the desktop exits has a bounded lease.
    if (!isAlive(row.pid) && (row.version !== version || row.handoffUntil <= Date.now())) {
      db.prepare('DELETE FROM reservation WHERE id=?').run(row.id);
      return null;
    }
    return row;
  }
  function peers() {
    return db.prepare('SELECT * FROM peers').all().filter(row => {
      if (isAlive(row.pid)) return true;
      db.prepare('DELETE FROM peers WHERE id=? AND pid=?').run(row.id, row.pid);
      return false;
    });
  }
  return {db, pid, isAlive, transaction, fence, peers, version};
}

function bindMcpRuntime({entryFile, version, workerKey, onUpdate, stateRoot, pollMs = 200}, runtime = process) {
  if (runtime.platform !== 'win32' || !runtime.versions?.electron || !runtime.env.ELECTRON_RUN_AS_NODE ||
      !runtime.execPath || !entryFile) return inert;
  const installed = path.join(path.dirname(runtime.execPath), 'resources', 'mcp', 'server.cjs');
  // Also cover an explicitly copied MCP script launched with the installed binary.
  if (path.relative(installed, entryFile) && !fs.existsSync(installed)) return inert;
  const r = openRegistry({version, executable:runtime.execPath, stateRoot});
  const id = workerKey || randomUUID();
  let closed = false, draining = false, calls = 0, timer;
  function close() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    process.removeListener('exit', close);
    // Keep the PID visible until Windows releases the executable image.
    try { r.db.prepare('UPDATE peers SET busy=0 WHERE id=? AND pid=?').run(id, r.pid); }
    finally { r.db.close(); }
  }
  function retire() {
    if (draining) return;
    draining = true;
    try { close(); } finally { onUpdate(); }
  }
  try {
    const blocked = r.transaction(() => {
      const reserved = !!r.fence();
      r.peers();
      if (!r.db.prepare(`INSERT INTO peers(id,pid,busy) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET busy=excluded.busy
        WHERE peers.pid=excluded.pid`).run(id, r.pid, Number(!!workerKey && !reserved)).changes) throw Error('MCP 进程登记冲突');
      return reserved;
    });
    if (blocked) { retire(); throw installing(); }
  } catch (error) {
    close();
    throw error;
  }
  process.once('exit', close);
  if (!workerKey) {
    timer = setInterval(() => {
      if (calls || closed) return;
      let reserved;
      try { reserved = r.fence(); } catch { return; }
      if (reserved) retire();
    }, pollMs);
    timer.unref();
  }
  async function run(operation) {
    if (closed || draining) throw installing();
    r.transaction(() => {
      if (r.fence()) throw installing();
      r.db.prepare('UPDATE peers SET busy=1 WHERE id=?').run(id);
    });
    calls++;
    try { return await operation(); }
    finally {
      if (!--calls && !workerKey && !closed) r.db.prepare('UPDATE peers SET busy=0 WHERE id=?').run(id);
    }
  }
  function launchWorker(key, spawn) {
    if (closed || draining) throw installing();
    return r.transaction(() => {
      if (r.fence()) throw installing();
      const child = spawn();
      // A detached child owns its slot before its parent can finish the stdio
      // call. Its bootstrap adopts this row using the same claim and OS PID.
      if (child.pid) r.db.prepare('INSERT INTO peers(id,pid,busy) VALUES(?,?,1)').run(key, child.pid);
      return child;
    });
  }
  return {run, launchWorker, close};
}

function createDesktopMcpGuard(options) {
  const id = randomUUID();
  let r, owned = false, live = new Set(), timer;
  const registry = () => r ??= openRegistry(options);
  function busy() {
    // A locked or temporarily unavailable registry must not stop normal desktop
    // work. The authoritative acquisition below still fails closed on install.
    try { return registry().peers().some(row => row.busy); } catch { return false; }
  }
  function reserve() {
    registry().transaction(() => {
      if (r.fence()) throw installing();
      const peers = r.peers();
      if (peers.some(row => row.busy)) throw active();
      r.db.prepare('INSERT INTO reservation(singleton,id,pid,version) VALUES(1,?,?,?)').run(id, r.pid, r.version);
      live = new Set(peers.map(row => row.pid));
    });
    owned = true;
  }
  function release() {
    if (!owned) return;
    r.db.prepare('DELETE FROM reservation WHERE id=?').run(id);
    owned = false;
  }
  async function waitForExit(ms = 5000) {
    const end = Date.now() + ms;
    while (owned) {
      for (const p of r.peers()) live.add(p.pid);
      for (const p of live) if (!r.isAlive(p)) live.delete(p);
      if (!live.size) return;
      if (Date.now() >= end) throw Error('云图 MCP 进程尚未退出，请稍后重试更新');
      await delay(60);
    }
    throw Error('本次更新已取消');
  }
  function handoff() {
    if (!owned) throw Error('本次更新已取消');
    r.db.prepare('UPDATE reservation SET handoffUntil=? WHERE id=?').run(Date.now() + 5 * 60000, id);
  }
  function watch(changed) {
    let last = busy();
    timer = setInterval(() => { const current = busy(); if (current !== last) { last = current; changed(); } }, 750);
    timer.unref();
  }
  function close(launched = false) {
    clearInterval(timer);
    if (!launched) release();
    r?.db.close();
  }
  return {busy, reserve, waitForExit, handoff, release, watch, close};
}

module.exports = {bindMcpRuntime, createDesktopMcpGuard};
