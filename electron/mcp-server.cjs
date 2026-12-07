'use strict';

const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { openJobs } = require('./mcp-jobs.cjs');
const { bindMcpRuntime } = require('./update-mcp.cjs');
const { createApiClient } = require('./mcp/client.cjs');
const { openGeneralUploads } = require('./mcp/upload-runner.cjs');
const { registerAllTools } = require('./mcp/register-tools.cjs');
const defaultConfig = require('../server.json');
const { version } = require('../package.json');

const defaultLocal = process.platform === 'win32' ? path.join(os.homedir(), 'AppData', 'Local') : os.homedir();
const defaultRoot = path.join(process.env.LOCALAPPDATA || defaultLocal, 'YuntuWorkbench', 'mcp');

function resolveConfig() {
  const config = { ...defaultConfig };
  if (process.env.YUNTU_API_BASE) config.apiBase = process.env.YUNTU_API_BASE;
  if (process.env.YUNTU_UPLOAD_HOST) config.uploadHost = process.env.YUNTU_UPLOAD_HOST;
  return config;
}

function argumentsForProcess(argv) {
  let dataRoot = process.env.YUNTU_MCP_DATA_ROOT && path.isAbsolute(process.env.YUNTU_MCP_DATA_ROOT)
    ? path.resolve(process.env.YUNTU_MCP_DATA_ROOT)
    : defaultRoot;
  let psdWorker;
  let generalWorker;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--data-root' && path.isAbsolute(argv[i + 1] || '')) {
      dataRoot = path.resolve(argv[++i]);
    } else if (argv[i] === '--worker' && !psdWorker && !generalWorker && argv[i + 2]) {
      psdWorker = [argv[++i], argv[++i]];
    } else if (argv[i] === '--general-worker' && !psdWorker && !generalWorker && argv[i + 2]) {
      generalWorker = [argv[++i], argv[++i]];
    } else {
      throw Error('云图 MCP 启动参数无效');
    }
  }
  return { dataRoot, psdWorker, generalWorker };
}

function loadTransferModule() {
  const bundled = path.join(__dirname, 'transfer.cjs');
  try {
    return require(bundled);
  } catch {
    return require(path.join(__dirname, 'mcp-transfer.cjs'));
  }
}

async function main() {
  const config = resolveConfig();
  const { dataRoot, psdWorker, generalWorker } = argumentsForProcess(process.argv.slice(2));
  const workerKey = psdWorker?.[1] || generalWorker?.[1];
  const runtime = bindMcpRuntime({
    entryFile: __filename,
    version,
    workerKey,
    onUpdate: () => process.exit(0),
  });

  let apiClient;
  let psdStore;
  let generalStore;

  function closeAll() {
    try { psdStore?.close(); } catch {}
    try { generalStore?.close(); } catch {}
    try { apiClient?.close(); } catch {}
    runtime.close();
  }
  process.once('exit', closeAll);

  function getApiClient() {
    return apiClient ??= createApiClient({ dataRoot, config });
  }

  function getPsdJobs() {
    return psdStore ??= openJobs({
      dataRoot,
      config,
      launch(id, token, failed) {
        const child = runtime.launchWorker(token, () => spawn(
          process.execPath,
          [__filename, '--data-root', dataRoot, '--worker', id, token],
          { detached: true, windowsHide: true, stdio: 'ignore', env: process.env },
        ));
        child.once('error', failed);
        child.unref();
      },
      transferMissing: args => loadTransferModule().transferMissing(args),
    });
  }

  function getGeneralUploads() {
    return generalStore ??= openGeneralUploads({
      dataRoot,
      apiClient: getApiClient(),
      launch(id, token, failed) {
        const child = runtime.launchWorker(token, () => spawn(
          process.execPath,
          [__filename, '--data-root', dataRoot, '--general-worker', id, token],
          { detached: true, windowsHide: true, stdio: 'ignore', env: process.env },
        ));
        child.once('error', failed);
        child.unref();
      },
    });
  }

  if (psdWorker) {
    try {
      await getPsdJobs().run(...psdWorker);
    } finally {
      closeAll();
    }
    return;
  }

  if (generalWorker) {
    try {
      await getGeneralUploads().runWorker(...generalWorker);
    } finally {
      closeAll();
    }
    return;
  }

  const server = new McpServer(
    { name: 'yuntu-workbench', version },
    {
      instructions: [
        '云图工作台全功能本机 MCP 服务（兼容 Antigravity 与 Codex）。',
        '1. 首次操作请先调用 get_capabilities 查看服务状态与当前登录态；未登录时调用 list_operators + auth_session(enter_operator 或 login)。',
        '2. 通用传图使用 scan_upload_sources → create_upload_job → get_upload_job / control_upload_job；完成后用 export_links 导出 Excel/CSV/JSON 链接表。',
        '3. PSD 套图备用补传继续沿用 submit_upload / get_upload / control_upload。',
        '4. 删除图片、修改密码、配置 R2 存储或禁用员工等高风险操作需显式传入 confirm: true。',
      ].join('\n'),
    },
  );

  registerAllTools({
    server,
    runtime,
    dataRoot,
    version,
    apiClient: getApiClient(),
    generalUploads: getGeneralUploads,
    psdJobs: getPsdJobs,
    config,
  });

  await server.connect(new StdioServerTransport());
}

main().catch(error => {
  process.stderr.write(String(error?.message || error) + '\n');
  process.exitCode = 1;
});
