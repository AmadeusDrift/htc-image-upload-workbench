import React, { useEffect, useState } from 'react';
import { CheckCircle2, Copy, Info, Link, RefreshCw, Terminal, Trash2 } from 'lucide-react';
import type { McpClientStatusItem, McpConfigStatus, McpProbeResult } from './desktop';

function statusBadge(item: McpClientStatusItem) {
  if (!item.configured) return { cls: 'disabled', label: '未配置' };
  if (item.upToDate && item.validPaths) return { cls: 'active', label: '已配置' };
  if (!item.validPaths) return { cls: 'failed', label: '路径失效' };
  return { cls: 'partial', label: '待更新' };
}

export function McpSettingsPanel({
  onError,
  notify,
}: {
  onError: (msg: string) => void;
  notify: (msg: string) => void;
}) {
  const desktop = typeof window !== 'undefined' ? window.desktop : undefined;
  const supported = Boolean(desktop?.getMcpConfigStatus && desktop?.configureMcpClient);
  const [status, setStatus] = useState<McpConfigStatus>();
  const [probe, setProbe] = useState<McpProbeResult>();
  const [busy, setBusy] = useState(false);

  const load = async () => {
    if (!desktop?.getMcpConfigStatus) return;
    setBusy(true);
    try {
      setStatus(await desktop.getMcpConfigStatus());
    } catch (error: any) {
      onError(error?.message || '无法读取 MCP 配置状态');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    void load();
  }, [supported]);

  const apply = async (client: 'antigravity' | 'codex' | 'all') => {
    if (!desktop?.configureMcpClient) return;
    setBusy(true);
    try {
      const next = await desktop.configureMcpClient(client);
      setStatus(next);
      const label = client === 'all' ? 'Antigravity 和 Codex' : client === 'antigravity' ? 'Antigravity' : 'Codex';
      notify(`已写入 ${label} MCP 配置，请在对应客户端重新加载 MCP 后使用`);
    } catch (error: any) {
      onError(error?.message || '写入 MCP 配置失败');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (client: 'antigravity' | 'codex') => {
    if (!desktop?.removeMcpClient) return;
    setBusy(true);
    try {
      const next = await desktop.removeMcpClient(client);
      setStatus(next);
      notify(`已移除 ${client === 'antigravity' ? 'Antigravity' : 'Codex'} 中的云图 MCP 配置`);
    } catch (error: any) {
      onError(error?.message || '移除 MCP 配置失败');
    } finally {
      setBusy(false);
    }
  };

  const runProbe = async () => {
    if (!desktop?.testMcpServer) return;
    setBusy(true);
    try {
      const result = await desktop.testMcpServer();
      setProbe(result);
      if (result.ok) {
        notify(`MCP 握手成功：共发现 ${result.toolCount} 个工具（${result.latencyMs}ms）`);
      } else {
        onError(result.error || 'MCP 握手检测失败');
      }
    } catch (error: any) {
      onError(error?.message || 'MCP 握手检测失败');
    } finally {
      setBusy(false);
    }
  };

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      notify(`已复制${label}`);
    } catch {
      notify('复制失败，请手动选中复制');
    }
  };

  if (!supported) {
    return (
      <div className="settings-layout">
        <section className="card settings-card">
          <h2>MCP 接入（Antigravity &amp; Codex）</h2>
          <div className="notice">
            <Info size={18} />
            <span>请在 Windows 桌面端「云图工作台」中一键配置本机 MCP，或在终端运行 <code>node scripts/setup-mcp.cjs --client all --check</code>。</span>
          </div>
        </section>
      </div>
    );
  }

  const clients: Array<{
    key: 'antigravity' | 'codex';
    title: string;
    subtitle: string;
    item: McpClientStatusItem | undefined;
    snippetLabel: string;
    snippetText: string;
  }> = [
    {
      key: 'antigravity',
      title: 'Antigravity',
      subtitle: '全局 MCP 配置文件（mcp_config.json，Stdio 传输）',
      item: status?.antigravity,
      snippetLabel: 'Antigravity JSON 配置',
      snippetText: status?.snippets.antigravityJson || '',
    },
    {
      key: 'codex',
      title: 'Codex',
      subtitle: '全局配置文件（config.toml，Stdio 传输）',
      item: status?.codex,
      snippetLabel: 'Codex 注册命令',
      snippetText: status?.snippets.codexCommand || '',
    },
  ];

  return (
    <div className="settings-layout">
      <section className="card settings-card">
        <div className="mcp-header">
          <div>
            <h2>MCP 接入（Antigravity &amp; Codex）</h2>
            <p className="muted">通过本机 Stdio MCP 开放云图工作台全部功能（登录、批量传图、PSD 补传、任务记录、文件管理、链接导出与账号配置）。</p>
          </div>
          <div className="actions">
            <button type="button" disabled={busy} onClick={() => void load()}><RefreshCw size={15} />刷新</button>
            <button type="button" className="primary" disabled={busy || !status?.target.exists} onClick={() => void apply('all')}>一键配置全部</button>
          </div>
        </div>

        {status && !status.target.exists && (
          <div className="notice warning">
            <Info size={18} />
            <span>未检测到本机 MCP 服务文件（{status.target.args[0] || status.target.command}）。开发模式请先运行 <code>npm run build:mcp</code>。</span>
          </div>
        )}

        {probe && (
          <div className={'notice ' + (probe.ok ? '' : 'danger')}>
            {probe.ok ? <CheckCircle2 size={18} /> : <Info size={18} />}
            <span>
              {probe.ok
                ? `MCP 自检通过：${probe.serverName} v${probe.version || '-'}，共暴露 ${probe.toolCount} 个全功能工具，握手耗时 ${probe.latencyMs}ms。`
                : `MCP 自检失败：${probe.error}`}
            </span>
          </div>
        )}

        <div className="mcp-client-list">
          {clients.map(client => {
            const badge = client.item ? statusBadge(client.item) : { cls: 'disabled', label: '检测中' };
            return (
              <article className="mcp-client-card" key={client.key}>
                <header>
                  <div>
                    <strong>{client.title}</strong>
                    <small>{client.subtitle}</small>
                  </div>
                  <span className={'badge ' + badge.cls}><i />{badge.label}</span>
                </header>
                <div className="mcp-path" title={client.item?.configPath || ''}>
                  <span>配置文件：</span>
                  <code>{client.item?.configPath || '读取中…'}</code>
                </div>
                {client.item?.entry && (
                  <div className="mcp-path" title={`${client.item.entry.command} ${(client.item.entry.args || []).join(' ')}`}>
                    <span>当前入口：</span>
                    <code>{client.item.entry.command} {(client.item.entry.args || []).join(' ')}</code>
                  </div>
                )}
                <div className="actions mcp-actions">
                  <button
                    type="button"
                    className={client.item?.configured && client.item.upToDate ? '' : 'primary'}
                    disabled={busy || !status?.target.exists}
                    onClick={() => void apply(client.key)}
                  >
                    <Terminal size={15} />
                    {client.item?.configured ? (client.item.upToDate ? '重新写入' : '更新配置') : '一键配置'}
                  </button>
                  <button
                    type="button"
                    disabled={busy || !client.snippetText}
                    onClick={() => void copyText(client.snippetText, client.snippetLabel)}
                  >
                    <Copy size={15} />复制配置
                  </button>
                  {client.item?.configured && (
                    <button
                      type="button"
                      className="danger-outline"
                      disabled={busy}
                      onClick={() => void remove(client.key)}
                    >
                      <Trash2 size={15} />移除
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      </section>

      <aside>
        <section className="card storage-summary">
          <header>
            <h2>本机 MCP 服务</h2>
            <span className={'badge ' + (status?.target.exists ? 'active' : 'pending')}>
              <i />{status?.target.exists ? '就绪' : '待构建'}
            </span>
          </header>
          <dl>
            <dt>服务名称</dt>
            <dd><code>{status?.serverName || 'yuntu'}</code></dd>
            <dt>运行模式</dt>
            <dd>{status?.target.mode === 'installed' ? '安装版内置（免 Node.js）' : '源码开发模式'}</dd>
            <dt>传输协议</dt>
            <dd>Local Stdio（兼容双端）</dd>
            <dt>数据目录</dt>
            <dd><code>{status?.dataRoot || '—'}</code></dd>
          </dl>
          <button
            type="button"
            className="wide"
            disabled={busy || !status?.target.exists}
            onClick={() => void runProbe()}
          >
            <Link size={17} />测试握手连接
          </button>
        </section>
        <div className="notice advice">
          <Info size={20} />
          <div>
            <b>使用提示</b>
            <p>写入配置时会自动保留你原有的其他 MCP 服务。配置完成后，在 Antigravity 或 Codex 中重新加载 MCP 即可直接调用云图全部功能。</p>
          </div>
        </div>
      </aside>
    </div>
  );
}
