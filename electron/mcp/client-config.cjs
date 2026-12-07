'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const SERVER_NAME = 'yuntu';

function defaultPaths({ homeDir = os.homedir(), localAppData = process.env.LOCALAPPDATA } = {}) {
  const localBase = localAppData || (process.platform === 'win32'
    ? path.join(homeDir, 'AppData', 'Local')
    : homeDir);
  return {
    antigravityConfig: path.join(homeDir, '.gemini', 'config', 'mcp_config.json'),
    codexConfig: path.join(homeDir, '.codex', 'config.toml'),
    installDir: path.join(localBase, 'Programs', 'yuntu-workbench'),
    mcpDataRoot: path.join(localBase, 'YuntuWorkbench', 'mcp'),
  };
}

function resolveMcpTarget({
  mode = 'auto',
  repoRoot = path.resolve(__dirname, '../..'),
  isPackaged = false,
  execPath = process.execPath,
  isElectron = Boolean(process.versions?.electron),
  homeDir = os.homedir(),
  localAppData = process.env.LOCALAPPDATA,
} = {}) {
  const paths = defaultPaths({ homeDir, localAppData });

  if (isPackaged) {
    const serverScript = path.join(path.dirname(execPath), 'resources', 'mcp', 'server.cjs');
    return {
      mode: 'installed',
      command: execPath,
      args: [serverScript],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      exists: fs.existsSync(execPath) && fs.existsSync(serverScript),
    };
  }

  const installedExe = path.join(paths.installDir, '云图工作台.exe');
  const installedScript = path.join(paths.installDir, 'resources', 'mcp', 'server.cjs');
  const installedReady = fs.existsSync(installedExe) && fs.existsSync(installedScript);

  if (mode === 'installed' || (mode === 'auto' && installedReady)) {
    return {
      mode: 'installed',
      command: installedExe,
      args: [installedScript],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      exists: installedReady,
    };
  }

  const builtScript = path.join(repoRoot, 'build', 'mcp', 'server.cjs');
  const sourceScript = path.join(repoRoot, 'electron', 'mcp-server.cjs');
  const serverScript = fs.existsSync(builtScript) ? builtScript : sourceScript;
  const env = isElectron ? { ELECTRON_RUN_AS_NODE: '1' } : {};
  return {
    mode: 'dev',
    command: execPath,
    args: [serverScript],
    env,
    exists: fs.existsSync(execPath) && fs.existsSync(serverScript),
  };
}

function atomicWriteText(filePath, content) {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const temp = resolved + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, content, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(temp, resolved);
  } finally {
    try { fs.unlinkSync(temp); } catch {}
  }
}

function buildAntigravityEntry(target) {
  const entry = {
    command: target.command,
    args: [...target.args],
  };
  if (target.env && Object.keys(target.env).length) {
    entry.env = { ...target.env };
  }
  return entry;
}

function readAntigravityConfig(filePath) {
  if (!fs.existsSync(filePath)) return { exists: false, doc: { mcpServers: {} }, entry: null };
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  let doc;
  try {
    doc = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    throw Error('Antigravity 配置文件不是有效的 JSON：' + filePath);
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw Error('Antigravity 配置文件根节点必须为 JSON 对象：' + filePath);
  }
  if (doc.mcpServers !== undefined && (!doc.mcpServers || typeof doc.mcpServers !== 'object' || Array.isArray(doc.mcpServers))) {
    throw Error('Antigravity 配置文件的 mcpServers 字段格式无效');
  }
  const entry = doc.mcpServers?.[SERVER_NAME] || null;
  return { exists: true, doc, entry };
}

function writeAntigravityConfig(filePath, target, serverName = SERVER_NAME) {
  const { doc } = readAntigravityConfig(filePath);
  const next = {
    ...doc,
    mcpServers: {
      ...(doc.mcpServers || {}),
      [serverName]: buildAntigravityEntry(target),
    },
  };
  atomicWriteText(filePath, JSON.stringify(next, null, 2) + '\n');
  return next.mcpServers[serverName];
}

function removeAntigravityConfig(filePath, serverName = SERVER_NAME) {
  if (!fs.existsSync(filePath)) return false;
  const { doc } = readAntigravityConfig(filePath);
  if (!doc.mcpServers || !Object.hasOwn(doc.mcpServers, serverName)) return false;
  const nextServers = { ...doc.mcpServers };
  delete nextServers[serverName];
  const next = { ...doc, mcpServers: nextServers };
  atomicWriteText(filePath, JSON.stringify(next, null, 2) + '\n');
  return true;
}

function tomlEscape(value) {
  return '"' + String(value)
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\r', '\\r')
    .replaceAll('\n', '\\n')
    .replaceAll('\t', '\\t') + '"';
}

function tomlUnescape(quoted) {
  if (!quoted) return '';
  if (quoted.startsWith("'") && quoted.endsWith("'")) {
    return quoted.slice(1, -1);
  }
  if (quoted.startsWith('"') && quoted.endsWith('"')) {
    try {
      return JSON.parse(quoted);
    } catch {
      return quoted.slice(1, -1);
    }
  }
  return quoted;
}

function splitTomlSections(content) {
  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const sections = [];
  let current = { header: null, lines: [] };
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[[^\]]+\]\s*(?:#.*)?$/.test(trimmed) && !trimmed.startsWith('[[')) {
      sections.push(current);
      const header = trimmed.replace(/\s*#.*$/, '').slice(1, -1).trim();
      current = { header, lines: [line] };
    } else {
      current.lines.push(line);
    }
  }
  sections.push(current);
  return sections;
}

function normalizeTomlHeader(header) {
  if (!header) return '';
  return header.split('.').map(part => {
    const t = part.trim();
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
      return t.slice(1, -1);
    }
    return t;
  }).join('.');
}

function parseCodexEntry(content, serverName = SERVER_NAME) {
  const sections = splitTomlSections(content);
  const mainKey = `mcp_servers.${serverName}`;
  const envKey = `mcp_servers.${serverName}.env`;
  const mainSection = sections.find(s => normalizeTomlHeader(s.header) === mainKey);
  if (!mainSection) return null;

  let command = '';
  let args = [];
  const env = {};

  for (const line of mainSection.lines.slice(1)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (key === 'command') {
      command = tomlUnescape(val.replace(/\s+#.*$/, '').trim());
    } else if (key === 'args') {
      const arrayMatch = val.match(/^\[(.*)\]/);
      if (arrayMatch) {
        const inner = arrayMatch[1].trim();
        if (inner) {
          const matches = inner.match(/"(?:\\.|[^"\\])*"|'(?:[^']*)'/g) || [];
          args = matches.map(tomlUnescape);
        }
      }
    } else if (key === 'env') {
      const inlineMatch = val.match(/^\{(.*)\}/);
      if (inlineMatch) {
        for (const pair of inlineMatch[1].split(',')) {
          const peq = pair.indexOf('=');
          if (peq === -1) continue;
          const ek = pair.slice(0, peq).trim().replace(/^["']|["']$/g, '');
          const ev = tomlUnescape(pair.slice(peq + 1).trim());
          if (ek) env[ek] = ev;
        }
      }
    }
  }

  const envSection = sections.find(s => normalizeTomlHeader(s.header) === envKey);
  if (envSection) {
    for (const line of envSection.lines.slice(1)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const ek = trimmed.slice(0, eq).trim().replace(/^["']|["']$/g, '');
      const ev = tomlUnescape(trimmed.slice(eq + 1).trim().replace(/\s+#.*$/, '').trim());
      if (ek) env[ek] = ev;
    }
  }

  return { command, args, ...(Object.keys(env).length ? { env } : {}) };
}

function buildCodexTomlBlock(target, serverName = SERVER_NAME) {
  const lines = [
    `[mcp_servers.${serverName}]`,
    `command = ${tomlEscape(target.command)}`,
    `args = [${target.args.map(tomlEscape).join(', ')}]`,
  ];
  const envEntries = Object.entries(target.env || {});
  if (envEntries.length) {
    lines.push('');
    lines.push(`[mcp_servers.${serverName}.env]`);
    for (const [k, v] of envEntries) {
      lines.push(`${k} = ${tomlEscape(v)}`);
    }
  }
  return lines.join('\n');
}

function stripCodexServerSections(content, serverName = SERVER_NAME) {
  const sections = splitTomlSections(content);
  const mainKey = `mcp_servers.${serverName}`;
  const envKey = `mcp_servers.${serverName}.env`;
  const kept = sections.filter(s => {
    const norm = normalizeTomlHeader(s.header);
    return norm !== mainKey && norm !== envKey;
  });
  return kept
    .map(s => s.lines.join('\n'))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd();
}

function readCodexConfig(filePath, serverName = SERVER_NAME) {
  if (!fs.existsSync(filePath)) return { exists: false, entry: null };
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  return { exists: true, entry: parseCodexEntry(raw, serverName) };
}

function writeCodexConfig(filePath, target, serverName = SERVER_NAME) {
  const existing = fs.existsSync(filePath)
    ? fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
    : '';
  const cleaned = stripCodexServerSections(existing, serverName);
  const block = buildCodexTomlBlock(target, serverName);
  const next = cleaned ? `${cleaned}\n\n${block}\n` : `${block}\n`;
  atomicWriteText(filePath, next);
  return parseCodexEntry(next, serverName);
}

function removeCodexConfig(filePath, serverName = SERVER_NAME) {
  if (!fs.existsSync(filePath)) return false;
  const existing = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  if (!parseCodexEntry(existing, serverName)) return false;
  const cleaned = stripCodexServerSections(existing, serverName);
  atomicWriteText(filePath, cleaned ? cleaned + '\n' : '');
  return true;
}

function sameEntry(entry, target) {
  if (!entry || typeof entry.command !== 'string') return false;
  const normPath = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  try {
    if (normPath(entry.command) !== normPath(target.command)) return false;
  } catch {
    return false;
  }
  const actualArgs = Array.isArray(entry.args) ? entry.args : [];
  if (actualArgs.length !== target.args.length) return false;
  for (let i = 0; i < target.args.length; i++) {
    try {
      if (normPath(actualArgs[i]) !== normPath(target.args[i])) return false;
    } catch {
      if (actualArgs[i] !== target.args[i]) return false;
    }
  }
  const actualEnv = entry.env || {};
  const expectedEnv = target.env || {};
  for (const [k, v] of Object.entries(expectedEnv)) {
    if (actualEnv[k] !== v) return false;
  }
  return true;
}

function entryFilesExist(entry) {
  if (!entry || typeof entry.command !== 'string') return false;
  if (!fs.existsSync(entry.command)) return false;
  const script = Array.isArray(entry.args) ? entry.args[0] : '';
  if (script && !fs.existsSync(script)) return false;
  return true;
}

function psQuote(value) {
  return "'" + String(value).replaceAll("'", "''") + "'";
}

function buildSnippets(target, serverName = SERVER_NAME) {
  const antigravityJson = JSON.stringify({
    mcpServers: {
      [serverName]: buildAntigravityEntry(target),
    },
  }, null, 2);
  const envFlags = Object.entries(target.env || {}).map(([k, v]) => `--env ${k}=${v}`).join(' ');
  const codexCommand = `codex mcp add ${serverName}${envFlags ? ' ' + envFlags : ''} -- ${psQuote(target.command)} ${target.args.map(psQuote).join(' ')}`;
  const codexToml = buildCodexTomlBlock(target, serverName);
  return { antigravityJson, codexCommand, codexToml };
}

function getClientStatus(options = {}) {
  const paths = defaultPaths(options);
  const target = resolveMcpTarget(options);
  const antigravity = readAntigravityConfig(paths.antigravityConfig);
  const codex = readCodexConfig(paths.codexConfig);
  const snippets = buildSnippets(target);

  function summarize(configPath, readResult) {
    const entry = readResult.entry;
    if (!entry) {
      return {
        configured: false,
        upToDate: false,
        validPaths: false,
        configPath,
        entry: null,
      };
    }
    return {
      configured: true,
      upToDate: sameEntry(entry, target),
      validPaths: entryFilesExist(entry),
      configPath,
      entry,
    };
  }

  return {
    serverName: SERVER_NAME,
    dataRoot: paths.mcpDataRoot,
    target,
    antigravity: summarize(paths.antigravityConfig, antigravity),
    codex: summarize(paths.codexConfig, codex),
    snippets,
  };
}

function configureClients(client = 'all', options = {}) {
  if (!['antigravity', 'codex', 'all'].includes(client)) {
    throw Error('client 必须为 antigravity、codex 或 all');
  }
  const paths = defaultPaths(options);
  const target = resolveMcpTarget(options);
  if (!target.exists) {
    throw Error(`MCP 启动目标不存在：${target.command} / ${target.args[0] || ''}`);
  }
  if (client === 'antigravity' || client === 'all') {
    writeAntigravityConfig(paths.antigravityConfig, target);
  }
  if (client === 'codex' || client === 'all') {
    writeCodexConfig(paths.codexConfig, target);
  }
  return getClientStatus(options);
}

function removeClients(client = 'all', options = {}) {
  if (!['antigravity', 'codex', 'all'].includes(client)) {
    throw Error('client 必须为 antigravity、codex 或 all');
  }
  const paths = defaultPaths(options);
  if (client === 'antigravity' || client === 'all') {
    removeAntigravityConfig(paths.antigravityConfig);
  }
  if (client === 'codex' || client === 'all') {
    removeCodexConfig(paths.codexConfig);
  }
  return getClientStatus(options);
}

async function probeMcpServer(target, { timeoutMs = 10000, dataRoot } = {}) {
  const startedAt = Date.now();
  const args = [...target.args, ...(dataRoot ? ['--data-root', dataRoot] : [])];
  const env = { ...process.env, ...(target.env || {}) };
  if (!target.env?.ELECTRON_RUN_AS_NODE) {
    delete env.ELECTRON_RUN_AS_NODE;
  }

  return new Promise(resolve => {
    let settled = false;
    let buffer = '';
    let stderrText = '';
    let initInfo = null;
    const child = spawn(target.command, args, {
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    function finish(result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const done = () => resolve({ ...result, latencyMs: Date.now() - startedAt });
      if (child.exitCode !== null || child.signalCode !== null) {
        done();
        return;
      }
      const exitWait = setTimeout(done, 500);
      child.once('exit', () => {
        clearTimeout(exitWait);
        done();
      });
      try { child.stdin.end(); } catch {}
      try { child.kill(); } catch {}
    }

    const timer = setTimeout(() => {
      finish({ ok: false, error: 'MCP 握手超时，请检查本机配置或重启后重试' + (stderrText ? ` (${stderrText.trim()})` : '') });
    }, timeoutMs);

    child.once('error', error => {
      finish({ ok: false, error: '无法启动 MCP 进程：' + error.message });
    });

    child.stderr.on('data', chunk => {
      if (stderrText.length < 2000) stderrText += chunk.toString('utf8');
    });

    child.stdout.on('data', chunk => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const nl = buffer.indexOf('\n');
        if (nl === -1) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          finish({ ok: false, error: 'MCP stdout 输出了非 JSON-RPC 内容：' + line.slice(0, 160) });
          return;
        }
        if (msg.id === 1 && msg.result) {
          initInfo = msg.result.serverInfo || {};
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
        } else if (msg.id === 2 && msg.result) {
          const tools = Array.isArray(msg.result.tools) ? msg.result.tools : [];
          finish({
            ok: true,
            serverName: initInfo?.name || SERVER_NAME,
            version: initInfo?.version || null,
            toolCount: tools.length,
            tools: tools.map(t => t.name),
          });
          return;
        } else if (msg.error) {
          finish({ ok: false, error: msg.error.message || 'MCP 返回错误' });
          return;
        }
      }
    });

    child.once('exit', code => {
      if (!settled) {
        finish({ ok: false, error: `MCP 进程意外退出（exit ${code}）${stderrText ? ': ' + stderrText.trim() : ''}` });
      }
    });

    const initReq = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'yuntu-probe', version: '1.0.0' },
      },
    };
    child.stdin.write(JSON.stringify(initReq) + '\n');
  });
}

module.exports = {
  SERVER_NAME,
  defaultPaths,
  resolveMcpTarget,
  readAntigravityConfig,
  writeAntigravityConfig,
  removeAntigravityConfig,
  readCodexConfig,
  writeCodexConfig,
  removeCodexConfig,
  parseCodexEntry,
  getClientStatus,
  configureClients,
  removeClients,
  probeMcpServer,
};
