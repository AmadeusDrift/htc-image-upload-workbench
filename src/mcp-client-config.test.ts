import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { McpSettingsPanel } from './McpSettingsPanel';

const require = createRequire(import.meta.url);
const clientConfig = require('../electron/mcp/client-config.cjs');

describe('MCP 双端配置（Antigravity & Codex）与自检', () => {
  let tempRoot: string;
  let fakeHome: string;
  let fakeLocal: string;
  let fakeExe: string;
  let fakeScript: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yuntu-mcp-cfg-'));
    fakeHome = path.join(tempRoot, 'home');
    fakeLocal = path.join(tempRoot, 'local');
    const installDir = path.join(fakeLocal, 'Programs', 'yuntu-workbench');
    fs.mkdirSync(path.join(installDir, 'resources', 'mcp'), { recursive: true });
    fakeExe = path.join(installDir, '云图工作台.exe');
    fakeScript = path.join(installDir, 'resources', 'mcp', 'server.cjs');
    fs.writeFileSync(fakeExe, 'MZ');
    fs.writeFileSync(fakeScript, '// fake server');
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('无损读写 Antigravity mcp_config.json 与 Codex config.toml 并保留其它配置', () => {
    const paths = clientConfig.defaultPaths({ homeDir: fakeHome, localAppData: fakeLocal });
    fs.mkdirSync(path.dirname(paths.antigravityConfig), { recursive: true });
    fs.writeFileSync(paths.antigravityConfig, JSON.stringify({
      mcpServers: {
        existing: { command: 'node', args: ['other.js'] },
      },
    }, null, 2));

    fs.mkdirSync(path.dirname(paths.codexConfig), { recursive: true });
    fs.writeFileSync(paths.codexConfig, [
      '# User Codex Config',
      'model = "gpt-5"',
      '',
      '[mcp_servers.other]',
      'command = "npx"',
      'args = ["-y", "other-mcp"]',
      '',
    ].join('\n'));

    const opts = { homeDir: fakeHome, localAppData: fakeLocal, mode: 'installed' };
    const before = clientConfig.getClientStatus(opts);
    expect(before.antigravity.configured).toBe(false);
    expect(before.codex.configured).toBe(false);
    expect(before.target.mode).toBe('installed');
    expect(before.target.command).toBe(fakeExe);

    const after = clientConfig.configureClients('all', opts);
    expect(after.antigravity.configured).toBe(true);
    expect(after.antigravity.upToDate).toBe(true);
    expect(after.antigravity.validPaths).toBe(true);
    expect(after.codex.configured).toBe(true);
    expect(after.codex.upToDate).toBe(true);
    expect(after.codex.validPaths).toBe(true);

    // Verify Antigravity preserved other servers and UTF-8 Chinese path
    const agyJson = JSON.parse(fs.readFileSync(paths.antigravityConfig, 'utf8'));
    expect(agyJson.mcpServers.existing).toEqual({ command: 'node', args: ['other.js'] });
    expect(agyJson.mcpServers.yuntu).toEqual({
      command: fakeExe,
      args: [fakeScript],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    });

    // Verify Codex preserved comments, top-level keys, and other MCP servers
    const codexRaw = fs.readFileSync(paths.codexConfig, 'utf8');
    expect(codexRaw).toContain('# User Codex Config');
    expect(codexRaw).toContain('model = "gpt-5"');
    expect(codexRaw).toContain('[mcp_servers.other]');
    expect(codexRaw).toContain('[mcp_servers.yuntu]');
    expect(codexRaw).toContain('[mcp_servers.yuntu.env]');
    expect(codexRaw).toContain('ELECTRON_RUN_AS_NODE = "1"');

    // Idempotent overwrite does not duplicate Codex sections
    clientConfig.configureClients('codex', opts);
    const codexRaw2 = fs.readFileSync(paths.codexConfig, 'utf8');
    expect(codexRaw2.match(/\[mcp_servers\.yuntu\]/g)?.length).toBe(1);

    // Clean removal preserves other entries
    const removed = clientConfig.removeClients('all', opts);
    expect(removed.antigravity.configured).toBe(false);
    expect(removed.codex.configured).toBe(false);
    const agyAfterRemove = JSON.parse(fs.readFileSync(paths.antigravityConfig, 'utf8'));
    expect(agyAfterRemove.mcpServers.existing).toBeTruthy();
    expect(agyAfterRemove.mcpServers.yuntu).toBeUndefined();
    const codexAfterRemove = fs.readFileSync(paths.codexConfig, 'utf8');
    expect(codexAfterRemove).toContain('[mcp_servers.other]');
    expect(codexAfterRemove).not.toContain('[mcp_servers.yuntu]');
  });

  it('真实握手探测 build/mcp/server.cjs 返回 24 个工具且 stdout 纯净', async () => {
    const serverBundle = path.resolve('build/mcp/server.cjs');
    expect(fs.existsSync(serverBundle)).toBe(true);
    const result = await clientConfig.probeMcpServer(
      { command: process.execPath, args: [serverBundle], env: {} },
      { dataRoot: path.join(tempRoot, 'probe-data'), timeoutMs: 10000 },
    );
    expect(result.ok).toBe(true);
    expect(result.serverName).toBe('yuntu-workbench');
    expect(result.toolCount).toBe(24);
    expect(result.tools).toContain('get_capabilities');
    expect(result.tools).toContain('create_upload_job');
    expect(result.tools).toContain('export_links');
    expect(result.tools).toContain('submit_upload');
  });

  it('桌面端与网页端均可正确渲染 McpSettingsPanel', () => {
    const html = renderToStaticMarkup(React.createElement(McpSettingsPanel, { onError: () => {}, notify: () => {} }));
    expect(html).toContain('MCP 接入');
    expect(html).toContain('Antigravity');
    expect(html).toContain('Codex');
  });
});
