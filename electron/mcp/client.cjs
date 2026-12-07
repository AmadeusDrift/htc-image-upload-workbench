'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const defaultConfig = require('../../server.json');

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function apiError(code, message, { status, retryable = false, retryAfterMs } = {}) {
  return Object.assign(new Error(message), { code, status, retryable, retryAfterMs });
}

function normalizeOrigin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw apiError('INVALID_API_BASE', '云图服务地址格式无效');
  }
  const isLoopback = LOOPBACK_HOSTS.has(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback)) ||
      url.username || url.password || url.hash || url.search || url.pathname !== '/') {
    throw apiError('INVALID_API_BASE', '云图服务地址无效');
  }
  return url.origin;
}

function openSessionDb(dataRoot) {
  fs.mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  const file = path.join(dataRoot, 'session.sqlite3');
  const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0), 0o600);
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.nlink !== 1) throw apiError('INVALID_STATE', '本机会话存储文件无效');
  } finally {
    fs.closeSync(fd);
  }
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=10000;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS device(
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      device_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions(
      origin TEXT PRIMARY KEY,
      token TEXT NOT NULL,
      user_id TEXT NOT NULL,
      username TEXT NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL,
      default_group_id TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
    );`);
  db.prepare('INSERT OR IGNORE INTO device(singleton,device_id,created_at) VALUES(1,?,?)')
    .run('mcp-general-' + randomUUID(), Date.now());
  return db;
}

function createApiClient({ dataRoot, config = {}, fetchImpl } = {}) {
  const cfg = { ...defaultConfig, ...config };
  const origin = normalizeOrigin(cfg.apiBase);
  const fetcher = fetchImpl || cfg.fetch || globalThis.fetch;
  const db = openSessionDb(dataRoot);
  const deviceRow = db.prepare('SELECT device_id FROM device WHERE singleton=1').get();
  const deviceId = deviceRow.device_id;

  const readSessionStmt = db.prepare('SELECT * FROM sessions WHERE origin=?');
  const saveSessionStmt = db.prepare(`INSERT INTO sessions(origin,token,user_id,username,display_name,role,default_group_id,updated_at)
    VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(origin) DO UPDATE SET
      token=excluded.token, user_id=excluded.user_id, username=excluded.username,
      display_name=excluded.display_name, role=excluded.role,
      default_group_id=excluded.default_group_id, updated_at=excluded.updated_at`);
  const updateSessionUserStmt = db.prepare(`UPDATE sessions SET user_id=?,username=?,display_name=?,role=?,default_group_id=?,updated_at=?
    WHERE origin=?`);
  const clearSessionStmt = db.prepare('DELETE FROM sessions WHERE origin=?');

  function rawSession() {
    return readSessionStmt.get(origin) || null;
  }

  function getSavedSession() {
    const row = rawSession();
    if (!row) return null;
    return {
      authenticated: true,
      user_id: row.user_id,
      username: row.username,
      display_name: row.display_name,
      role: row.role,
      default_group_id: row.default_group_id || null,
      updated_at: new Date(row.updated_at).toISOString(),
    };
  }

  function persistSession(token, user, groups) {
    const existing = rawSession();
    const activeGroups = Array.isArray(groups) ? groups.filter(g => g && g.status !== 'disabled') : [];
    const keepGroup = existing && existing.user_id === user.id && activeGroups.some(g => g.id === existing.default_group_id);
    const defaultGroupId = keepGroup ? existing.default_group_id : (activeGroups[0]?.id || '');
    saveSessionStmt.run(
      origin,
      token,
      user.id,
      user.username,
      user.displayName || user.username,
      user.role || 'employee',
      defaultGroupId,
      Date.now(),
    );
    return defaultGroupId || null;
  }

  function setDefaultGroup(groupId) {
    const row = rawSession();
    if (!row) throw apiError('AUTH_REQUIRED', '请先调用 auth_session 登录或选择操作员账号');
    updateSessionUserStmt.run(row.user_id, row.username, row.display_name, row.role, groupId || '', Date.now(), origin);
    return getSavedSession();
  }

  function getAuthToken() {
    return rawSession()?.token || '';
  }

  function clearLocalSession() {
    clearSessionStmt.run(origin);
  }

  async function request(route, { method = 'GET', body, query, auth = true, timeoutMs = 15000, signal } = {}) {
    const token = auth ? getAuthToken() : '';
    if (auth && !token) {
      throw apiError('AUTH_REQUIRED', '当前未登录云图工作台，请先调用 auth_session（支持 enter_operator 免密进入或 login 账密登录）', { status: 401 });
    }
    const url = new URL(origin + (route.startsWith('/api') ? route : '/api' + route));
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null || value === '') continue;
        if (Array.isArray(value)) {
          for (const entry of value) {
            if (entry !== undefined && entry !== null && entry !== '') url.searchParams.append(key, String(entry));
          }
        } else {
          url.searchParams.set(key, String(value));
        }
      }
    }
    const headers = { 'X-Device-Id': deviceId };
    if (auth && token) headers.Authorization = 'Bearer ' + token;
    const init = { method, headers, redirect: 'error' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const timeout = AbortSignal.timeout(timeoutMs);
    init.signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response;
    try {
      response = await fetcher(url.toString(), init);
    } catch (error) {
      if (signal?.aborted) throw apiError('ABORTED', '请求已取消', { retryable: true });
      throw apiError('NETWORK_ERROR', timeout.aborted ? '连接云图服务超时，请稍后重试' : '无法连接云图服务：' + (error?.message || error), { retryable: true });
    }
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok) {
      if (response.status === 401 && auth && getAuthToken() === token) {
        clearLocalSession();
      }
      const message = typeof data?.error === 'string' && data.error
        ? data.error
        : '云图服务返回 HTTP ' + response.status;
      const retryAfter = Number(response.headers?.get?.('retry-after'));
      const retryAfterMs = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(30000, Math.max(500, retryAfter * 1000))
        : undefined;
      const transient = response.status === 408 || response.status === 429 || response.status >= 500;
      const code = response.status === 401
        ? 'AUTH_REQUIRED'
        : response.status === 403
          ? 'FORBIDDEN'
          : response.status === 404
            ? 'NOT_FOUND'
            : response.status === 429
              ? 'RATE_LIMITED'
              : transient
                ? 'NETWORK_ERROR'
                : 'REMOTE_ERROR';
      throw apiError(code, message, { status: response.status, retryable: transient, retryAfterMs });
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw apiError('REMOTE_PROTOCOL_ERROR', '云图服务响应格式无效');
    }
    return data;
  }

  async function health() {
    return request('/health', { auth: false, timeoutMs: 5000 });
  }

  async function operatorStatus() {
    return request('/operator-status', { auth: false });
  }

  async function enterOperator(username) {
    const data = await request('/operator-entry', {
      method: 'POST',
      auth: false,
      body: { username, deviceId },
    });
    if (typeof data.token !== 'string' || !data.user?.id) {
      throw apiError('REMOTE_PROTOCOL_ERROR', '操作员登录响应异常');
    }
    const defaultGroupId = persistSession(data.token, data.user, data.groups);
    return {
      authenticated: true,
      device_id: deviceId,
      user: data.user,
      groups: data.groups || [],
      default_group_id: defaultGroupId,
    };
  }

  async function login(username, password) {
    const data = await request('/login', {
      method: 'POST',
      auth: false,
      body: { username, password, deviceId },
    });
    if (typeof data.token !== 'string' || !data.user?.id) {
      throw apiError('REMOTE_PROTOCOL_ERROR', '登录响应异常');
    }
    const defaultGroupId = persistSession(data.token, data.user, data.groups);
    return {
      authenticated: true,
      device_id: deviceId,
      user: data.user,
      groups: data.groups || [],
      default_group_id: defaultGroupId,
    };
  }

  async function setupAdmin({ setupToken, username, displayName, password }) {
    const data = await request('/setup', {
      method: 'POST',
      auth: false,
      body: { setupToken, username, displayName, password, deviceId },
    });
    if (typeof data.token !== 'string' || !data.user?.id) {
      throw apiError('REMOTE_PROTOCOL_ERROR', '初始化管理员响应异常');
    }
    const defaultGroupId = persistSession(data.token, data.user, data.groups);
    return {
      authenticated: true,
      device_id: deviceId,
      user: data.user,
      groups: data.groups || [],
      default_group_id: defaultGroupId,
    };
  }

  async function me() {
    const saved = rawSession();
    if (!saved) {
      return { authenticated: false, device_id: deviceId, user: null, groups: [], default_group_id: null };
    }
    const data = await request('/me', { auth: true });
    const defaultGroupId = persistSession(saved.token, data.user, data.groups);
    return {
      authenticated: true,
      device_id: deviceId,
      user: data.user,
      groups: data.groups || [],
      default_group_id: defaultGroupId,
    };
  }

  async function logout() {
    const hadSession = !!rawSession();
    let remoteRevoked = false;
    if (hadSession) {
      try {
        await request('/logout', { method: 'POST', body: {}, auth: true, timeoutMs: 5000 });
        remoteRevoked = true;
      } catch {
        // Clear local session regardless of network or expired token failure.
      }
      clearLocalSession();
    }
    return { ok: true, had_session: hadSession, remote_revoked: remoteRevoked };
  }

  async function changePassword(oldPassword, newPassword) {
    const data = await request('/password', {
      method: 'POST',
      auth: true,
      body: { oldPassword, newPassword },
    });
    return { ok: data.ok === true };
  }

  return {
    origin,
    uploadHost: cfg.uploadHost,
    deviceId,
    getSavedSession,
    setDefaultGroup,
    getAuthToken,
    clearLocalSession,
    request,
    health,
    operatorStatus,
    enterOperator,
    login,
    setupAdmin,
    me,
    logout,
    changePassword,
    close: () => db.close(),
  };
}

module.exports = { createApiClient, normalizeOrigin, apiError };
