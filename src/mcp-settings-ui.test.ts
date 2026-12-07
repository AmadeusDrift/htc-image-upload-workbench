// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpSettingsPanel } from './McpSettingsPanel';
import type { McpConfigStatus } from './desktop';

describe('设置页 MCP 接入面板交互测试', () => {
  let host: HTMLDivElement;
  let root: Root;

  const baseStatus = (configured = false): McpConfigStatus => ({
    serverName: 'yuntu',
    dataRoot: 'C:\\Users\\demo\\AppData\\Local\\YuntuWorkbench\\mcp',
    target: {
      mode: 'installed',
      command: 'C:\\Users\\demo\\AppData\\Local\\Programs\\yuntu-workbench\\云图工作台.exe',
      args: ['C:\\Users\\demo\\AppData\\Local\\Programs\\yuntu-workbench\\resources\\mcp\\server.cjs'],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      exists: true,
    },
    antigravity: {
      configured,
      upToDate: configured,
      validPaths: configured,
      configPath: 'C:\\Users\\demo\\.gemini\\config\\mcp_config.json',
      entry: configured ? { command: '云图工作台.exe', args: ['server.cjs'], env: { ELECTRON_RUN_AS_NODE: '1' } } : null,
    },
    codex: {
      configured,
      upToDate: configured,
      validPaths: configured,
      configPath: 'C:\\Users\\demo\\.codex\\config.toml',
      entry: configured ? { command: '云图工作台.exe', args: ['server.cjs'], env: { ELECTRON_RUN_AS_NODE: '1' } } : null,
    },
    snippets: {
      antigravityJson: '{"mcpServers":{"yuntu":{}}}',
      codexCommand: 'codex mcp add yuntu -- ...',
      codexToml: '[mcp_servers.yuntu]',
    },
  });

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    delete (window as any).desktop;
    vi.unstubAllGlobals();
  });

  it('在桌面端展示双端状态并支持一键配置全部、握手测试和移除', async () => {
    const getMcpConfigStatus = vi.fn().mockResolvedValue(baseStatus(false));
    const configureMcpClient = vi.fn().mockResolvedValue(baseStatus(true));
    const removeMcpClient = vi.fn().mockResolvedValue(baseStatus(false));
    const testMcpServer = vi.fn().mockResolvedValue({
      ok: true, serverName: 'yuntu-workbench', version: '1.6.0', toolCount: 24, latencyMs: 180,
    });
    (window as any).desktop = { getMcpConfigStatus, configureMcpClient, removeMcpClient, testMcpServer };

    const onError = vi.fn();
    const notify = vi.fn();
    await act(async () => {
      root.render(React.createElement(McpSettingsPanel, { onError, notify }));
    });

    expect(getMcpConfigStatus).toHaveBeenCalledOnce();
    expect(host.textContent).toContain('Antigravity');
    expect(host.textContent).toContain('Codex');
    expect(host.textContent).toContain('未配置');

    const btn = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.includes(label))!;
    await act(async () => { btn('一键配置全部').click(); });
    expect(configureMcpClient).toHaveBeenCalledWith('all');
    expect(host.textContent).toContain('已配置');
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('Antigravity 和 Codex'));

    await act(async () => { btn('测试握手连接').click(); });
    expect(testMcpServer).toHaveBeenCalledOnce();
    expect(host.textContent).toContain('共暴露 24 个全功能工具');

    await act(async () => { btn('移除').click(); });
    expect(removeMcpClient).toHaveBeenCalledWith('antigravity');
    expect(onError).not.toHaveBeenCalled();
  });
});
