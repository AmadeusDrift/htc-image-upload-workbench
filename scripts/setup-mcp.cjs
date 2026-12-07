'use strict';

const {
  getClientStatus,
  configureClients,
  removeClients,
  probeMcpServer,
} = require('../electron/mcp/client-config.cjs');

function parseArgs(argv) {
  const opts = { client: 'all', mode: 'auto', action: 'install', check: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--client' && argv[i + 1]) opts.client = argv[++i];
    else if (arg === '--mode' && argv[i + 1]) opts.mode = argv[++i];
    else if (arg === '--status') opts.action = 'status';
    else if (arg === '--remove') opts.action = 'remove';
    else if (arg === '--check') opts.check = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.action = 'help';
    else throw Error('未知参数：' + arg);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.action === 'help') {
    process.stdout.write([
      '云图工作台 MCP 双端（Antigravity & Codex）配置工具',
      '',
      '用法：node scripts/setup-mcp.cjs [选项]',
      '  --client <antigravity|codex|all>  目标客户端（默认 all）',
      '  --mode <auto|installed|dev>       MCP 入口模式（默认 auto）',
      '  --status                          仅查看当前配置状态',
      '  --remove                          从目标客户端移除 yuntu MCP 配置',
      '  --check                           执行真实 Stdio 握手与工具列表自检',
      '  --json                            以 JSON 输出结果',
      '',
    ].join('\n'));
    return;
  }

  let status;
  if (opts.action === 'status') {
    status = getClientStatus({ mode: opts.mode });
  } else if (opts.action === 'remove') {
    status = removeClients(opts.client, { mode: opts.mode });
  } else {
    status = configureClients(opts.client, { mode: opts.mode });
  }

  let probe = null;
  if (opts.check) {
    probe = await probeMcpServer(status.target);
  }

  const output = { action: opts.action, client: opts.client, status, ...(probe ? { probe } : {}) };
  if (opts.json) {
    process.stdout.write(JSON.stringify(output, null, 2) + '\n');
  } else {
    process.stdout.write(`目标入口 (${status.target.mode}): ${status.target.command} ${status.target.args.join(' ')}\n`);
    process.stdout.write(`Antigravity (${status.antigravity.configPath}): ${status.antigravity.configured ? (status.antigravity.upToDate ? '已配置且最新' : '已配置（需更新）') : '未配置'}\n`);
    process.stdout.write(`Codex       (${status.codex.configPath}): ${status.codex.configured ? (status.codex.upToDate ? '已配置且最新' : '已配置（需更新）') : '未配置'}\n`);
    if (probe) {
      if (probe.ok) {
        process.stdout.write(`MCP 握手检测通过：${probe.serverName} v${probe.version}，共 ${probe.toolCount} 个工具（${probe.latencyMs}ms）\n`);
      } else {
        process.stdout.write(`MCP 握手检测失败：${probe.error}\n`);
        process.exitCode = 1;
      }
    }
  }
}

main().catch(error => {
  process.stderr.write(String(error?.message || error) + '\n');
  process.exitCode = 1;
});
