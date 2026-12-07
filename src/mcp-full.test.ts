import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import Excel from 'exceljs';
import sharp from 'sharp';

function createMockYuntuServer() {
  const objects = new Map<string, { bytes: Buffer; contentType: string }>();
  const groups = [{ id: 'g-1', name: '默认运营组', status: 'active', permissions: { upload: true, view: true, export: true, delete: true } }];
  const users = [
    { id: 'u-alpha', username: 'alpha', displayName: '运营Alpha', role: 'employee', status: 'active', groupIds: ['g-1'], permissions: { upload: true, view: true, export: true, delete: true } },
    { id: 'u-admin', username: 'admin', displayName: '系统管理员', role: 'admin', status: 'active', groupIds: ['g-1'], permissions: { upload: true, view: true, export: true, delete: true } },
  ];
  const sessions = new Map<string, { user: any; deviceId: string }>();
  const tasks = new Map<string, any>();
  const files = new Map<string, any>();
  let settings = { retries: 3, scanSubfolders: true, checkDuplicates: true, compressPng: true, jpegQuality: 90, notify: true, exportFormat: 'xlsx', sort: 'name' };
  const auditEvents: any[] = [];
  let storageConfigured = true;
  let origin = '';

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', origin);
    const pathname = url.pathname;
    const method = req.method || 'GET';

    const send = (status: number, body: any) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };

    const readBody = async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks);
    };

    if (method === 'PUT' && pathname.startsWith('/r2/images/')) {
      const key = pathname.slice('/r2/'.length);
      const bytes = await readBody();
      objects.set(key, { bytes, contentType: String(req.headers['content-type'] || 'application/octet-stream') });
      res.writeHead(200);
      res.end();
      return;
    }

    if (pathname === '/api/health' && method === 'GET') {
      return send(200, {
        ok: true, initialized: true, storageReady: storageConfigured,
        operatorEntryEnabled: true, batchUpload: true, packedUpload: true, mockupUpload: true,
        limits: { global: 20, perDevice: 20, allocation: 'dynamic-device' }, version: '1.6.0',
      });
    }

    if (pathname === '/api/operator-status' && method === 'GET') {
      return send(200, {
        profiles: [{ username: 'alpha', id: 'u-alpha', displayName: '运营Alpha', available: true, onlineDevices: 0, uploadingDevices: 0, uploadSlots: 0 }],
        globalSlots: 0, globalLimit: 20,
      });
    }

    const raw = (method === 'POST' || method === 'PATCH') ? await readBody() : Buffer.alloc(0);
    const body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    const deviceId = String(req.headers['x-device-id'] || '');

    if (pathname === '/api/operator-entry' && method === 'POST') {
      const user = users.find(u => u.username === body.username && u.role === 'employee');
      if (!user) return send(403, { error: '此操作员不可用' });
      const token = 'tok-' + randomUUID();
      sessions.set(token, { user, deviceId });
      return send(200, { token, user, groups });
    }

    if (pathname === '/api/login' && method === 'POST') {
      const user = users.find(u => u.username === body.username);
      if (!user || body.password !== 'Pass123456') return send(401, { error: '用户名或密码错误' });
      const token = 'tok-' + randomUUID();
      sessions.set(token, { user, deviceId });
      return send(200, { token, user, groups });
    }

    const token = String(req.headers.authorization || '').replace(/^Bearer /, '');
    const sess = sessions.get(token);
    if (!sess || sess.deviceId !== deviceId) return send(401, { error: '请先登录' });
    const actor = sess.user;

    if (pathname === '/api/me' && method === 'GET') return send(200, { user: actor, groups });
    if (pathname === '/api/logout' && method === 'POST') {
      sessions.delete(token);
      return send(200, { ok: true });
    }
    if (pathname === '/api/password' && method === 'POST') return send(200, { ok: true });
    if (pathname === '/api/uploads/activity' && method === 'POST') return send(200, { ok: true });

    if (pathname === '/api/tasks' && method === 'POST') {
      const id = 'task-' + (tasks.size + 1);
      const task = { id, userId: actor.id, groupId: body.groupId, name: body.name, createdAt: new Date().toISOString(), sourceClient: 'yuntu' };
      tasks.set(id, task);
      return send(200, { task });
    }
    if (pathname === '/api/tasks' && method === 'GET') {
      return send(200, { tasks: [...tasks.values()], total: tasks.size });
    }
    const taskFilesMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/files$/);
    if (taskFilesMatch && method === 'POST') {
      const taskId = taskFilesMatch[1];
      const task = tasks.get(taskId);
      const result = body.files.map((item: any) => {
        const id = randomUUID();
        const row = {
          id, clientId: item.clientId, taskId, groupId: task.groupId, userId: actor.id,
          name: item.name, relativePath: item.relativePath, size: item.size,
          contentType: item.contentType, sha256: item.sha256, objectKey: `images/${id}`,
          status: 'pending', error: null, createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 7 * 86400000).toISOString(), url: '',
        };
        files.set(id, row);
        return row;
      });
      return send(200, { files: result });
    }
    const leaseBatchMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/upload-leases$/);
    if (leaseBatchMatch && method === 'POST') {
      const grants = (body.fileIds || []).map((fileId: string) => {
        const row = files.get(fileId);
        row.status = 'uploading';
        const sig = 'a'.repeat(64);
        return {
          fileId,
          leaseId: 'lease-' + fileId.slice(0, 8),
          uploadUrl: `${origin}/r2/images/${fileId}?X-Amz-Signature=${sig}&X-Amz-SignedHeaders=host`,
          headers: { 'content-type': row.contentType },
          expiresAt: new Date(Date.now() + 300000).toISOString(),
        };
      });
      return send(200, { pool: 'company', quota: 20, used: grants.length, globalUsed: grants.length, globalLimit: 20, uploadingDevices: 1, unavailable: [], receipts: [], grants });
    }
    const completeMatch = pathname.match(/^\/api\/files\/([^/]+)\/complete$/);
    if (completeMatch && method === 'POST') {
      const row = files.get(completeMatch[1]);
      const obj = objects.get(row.objectKey);
      if (!obj || obj.bytes.length !== row.size) return send(409, { error: 'R2对象大小不匹配' });
      row.status = 'success';
      row.url = `${origin}/img/${row.id}`;
      return send(200, { file: row });
    }
    const taskDetailMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
    if (taskDetailMatch && method === 'GET') {
      const task = tasks.get(taskDetailMatch[1]);
      if (!task) return send(404, { error: '任务不存在' });
      return send(200, { task, files: [...files.values()].filter(f => f.taskId === task.id), nextCursor: null });
    }
    if (taskDetailMatch && method === 'PATCH') {
      const task = tasks.get(taskDetailMatch[1]);
      if (!task) return send(404, { error: '任务不存在' });
      task.name = body.name;
      return send(200, { id: task.id, name: task.name });
    }

    if (pathname === '/api/files' && method === 'GET') {
      const list = [...files.values()].filter(f => f.status !== 'deleted');
      return send(200, { files: list, total: list.length });
    }
    const fileDetailMatch = pathname.match(/^\/api\/files\/([^/]+)$/);
    if (fileDetailMatch && method === 'GET') {
      const row = files.get(fileDetailMatch[1]);
      if (!row) return send(404, { error: '文件不存在' });
      return send(200, { file: row });
    }
    if (pathname === '/api/files/delete' && method === 'POST') {
      let deleted = 0;
      for (const id of body.ids || []) {
        const row = files.get(id);
        if (row && row.status !== 'deleted') {
          row.status = 'deleted';
          deleted++;
        }
      }
      auditEvents.push({ id: randomUUID(), userId: actor.id, action: 'files.delete', detail: JSON.stringify(body), createdAt: new Date().toISOString() });
      return send(200, { deleted });
    }

    if (pathname === '/api/export' && method === 'GET') {
      const taskId = url.searchParams.get('taskId');
      const eligible = [...files.values()].filter(f => f.status === 'success' && (!taskId || f.taskId === taskId));
      if (url.searchParams.get('verify') === '1') {
        return send(200, { verified: true, snapshot: 'snap-1', snapshotAt: '2026-12-07T00:00:00.000Z', eligibleCount: eligible.length, unfinishedCount: 0 });
      }
      return send(200, {
        snapshot: 'snap-1',
        snapshotAt: '2026-12-07T00:00:00.000Z',
        eligibleCount: eligible.length,
        unfinishedCount: 0,
        maxPageSize: 4000,
        nextCursor: null,
        files: eligible.map(f => ({
          taskId: f.taskId, groupId: f.groupId, name: f.name, relativePath: f.relativePath,
          url: f.url, size: f.size, createdAt: f.createdAt,
        })),
      });
    }

    if (pathname === '/api/settings' && method === 'GET') {
      return send(200, { settings, storage: { ready: storageConfigured, endpoint: 'https://r2.invalid', bucket: 'images', publicBaseUrl: origin + '/img' } });
    }
    if (pathname === '/api/settings' && method === 'PATCH') {
      settings = { ...settings, ...body.settings };
      return send(200, { ok: true });
    }
    if (pathname === '/api/storage' && method === 'POST') {
      if (actor.role !== 'admin') return send(403, { error: '需要管理员权限' });
      storageConfigured = true;
      return send(200, { ok: true });
    }
    if (pathname === '/api/storage/test' && method === 'POST') {
      if (actor.role !== 'admin') return send(403, { error: '需要管理员权限' });
      return send(200, { ok: true, message: 'R2直传、文件确认和桶绑定均已验证' });
    }

    if (pathname === '/api/groups' && method === 'GET') return send(200, { groups });
    if (pathname === '/api/groups' && method === 'POST') {
      if (actor.role !== 'admin') return send(403, { error: '需要管理员权限' });
      const g = { id: 'g-' + (groups.length + 1), name: body.name, status: 'active', permissions: { upload: true, view: true, export: true, delete: true } };
      groups.push(g);
      return send(200, { group: g });
    }
    const groupPatch = pathname.match(/^\/api\/groups\/([^/]+)$/);
    if (groupPatch && method === 'PATCH') {
      if (actor.role !== 'admin') return send(403, { error: '需要管理员权限' });
      const g = groups.find(item => item.id === groupPatch[1]);
      if (!g) return send(404, { error: '业务账号不存在' });
      if (body.name) g.name = body.name;
      if (body.status) g.status = body.status;
      return send(200, { ok: true });
    }

    if (pathname === '/api/users' && method === 'GET') {
      if (actor.role !== 'admin') return send(403, { error: '需要管理员权限' });
      return send(200, { users });
    }
    if (pathname === '/api/users' && method === 'POST') {
      if (actor.role !== 'admin') return send(403, { error: '需要管理员权限' });
      const u = { id: 'u-' + (users.length + 1), username: body.username, displayName: body.displayName, role: body.role || 'employee', status: body.status || 'active', groupIds: body.groupIds || [], permissions: body.permissions };
      users.push(u);
      return send(200, { user: u });
    }
    const userPatch = pathname.match(/^\/api\/users\/([^/]+)$/);
    if (userPatch && method === 'PATCH') {
      if (actor.role !== 'admin') return send(403, { error: '需要管理员权限' });
      const u = users.find(item => item.id === userPatch[1]);
      if (!u) return send(404, { error: '员工不存在' });
      if (body.displayName) u.displayName = body.displayName;
      if (body.status) u.status = body.status;
      return send(200, { user: u });
    }

    if (pathname === '/api/audit' && method === 'GET') {
      if (actor.role !== 'admin') return send(403, { error: '需要管理员权限' });
      return send(200, { events: auditEvents });
    }

    return send(404, { error: '接口不存在' });
  });

  return {
    async start() {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address() as any;
      origin = `http://127.0.0.1:${addr.port}`;
      return { origin, host: `127.0.0.1:${addr.port}` };
    },
    async stop() {
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

describe('云图工作台全功能 MCP 端到端测试（Antigravity & Codex 协议兼容）', () => {
  let tempDir: string;
  let mockServer: ReturnType<typeof createMockYuntuServer>;
  let client: Client;
  let transport: StdioClientTransport;

  async function callTool(name: string, args: Record<string, any> = {}) {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as any)?.[0]?.text || '';
    return { isError: Boolean(res.isError), text, data: res.isError ? null : JSON.parse(text) };
  }

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yuntu-mcp-e2e-'));
    mockServer = createMockYuntuServer();
    const { origin, host } = await mockServer.start();
    const serverBundle = path.resolve('build/mcp/server.cjs');
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverBundle, '--data-root', path.join(tempDir, 'mcp-data')],
      env: {
        ...process.env,
        YUNTU_API_BASE: origin,
        YUNTU_UPLOAD_HOST: host,
      } as Record<string, string>,
    });
    client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(transport);
  });

  afterEach(async () => {
    await client?.close().catch(() => {});
    await mockServer?.stop().catch(() => {});
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('所有 24 个工具的 JSON Schema 均符合 Antigravity 与 Codex 严格规范', async () => {
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(24);
    for (const tool of tools) {
      expect(tool.name).toBeTruthy();
      expect(tool.description).toBeTruthy();
      expect(tool.inputSchema.type).toBe('object');
      const serialized = JSON.stringify(tool.inputSchema);
      expect(serialized).not.toContain('"oneOf"');
      expect(serialized).not.toContain('"anyOf"');
    }
  });

  it('打通完整链路：免密登录 → 扫描与后台上传 → 记录/文件/导出 → 设置与管理员功能', async () => {
    // 1. Capabilities & Operators
    const cap = await callTool('get_capabilities');
    expect(cap.isError).toBe(false);
    expect(cap.data.clients_supported).toEqual(['antigravity', 'codex']);
    expect(cap.data.service.reachable).toBe(true);
    expect(cap.data.general_session.authenticated).toBe(false);

    const ops = await callTool('list_operators');
    expect(ops.isError).toBe(false);
    expect(ops.data.profiles[0].username).toBe('alpha');

    // 2. Enter operator session
    const entered = await callTool('auth_session', { action: 'enter_operator', username: 'alpha' });
    expect(entered.isError).toBe(false);
    expect(entered.data.authenticated).toBe(true);
    expect(entered.data.default_group_id).toBe('g-1');

    // 3. Prepare local product images
    const productDir = path.join(tempDir, '00123-测试商品');
    await fs.mkdir(productDir, { recursive: true });
    for (const idx of [1, 2]) {
      const jpg = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: idx * 40, g: 80, b: 120 } } }).jpeg().toBuffer();
      await fs.writeFile(path.join(productDir, `图${idx}.jpg`), jpg);
    }

    // 4. Scan & create upload job (real detached worker)
    const scan = await callTool('scan_upload_sources', { paths: [productDir] });
    expect(scan.isError).toBe(false);
    expect(scan.data.total_files).toBe(2);
    expect(scan.data.group_count).toBe(1);

    const reqId = randomUUID();
    const created = await callTool('create_upload_job', { paths: [productDir], name: '自动化测试批次', request_id: reqId });
    expect(created.isError).toBe(false);
    const jobId = created.data.job_id;

    // Wait for detached background worker to finish uploading both images
    let jobState: any;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const poll = await callTool('get_upload_job', { job_id: jobId });
      expect(poll.isError).toBe(false);
      jobState = poll.data;
      if (['completed', 'partial', 'failed'].includes(jobState.status)) break;
      await new Promise(r => setTimeout(r, 150));
    }
    expect(jobState.status).toBe('completed');
    expect(jobState.uploaded_files).toBe(2);
    expect(jobState.remote_task_ids).toHaveLength(1);
    const remoteTaskId = jobState.remote_task_ids[0];

    const localList = await callTool('list_upload_jobs', { limit: 10 });
    expect(localList.data.jobs.some((j: any) => j.job_id === jobId)).toBe(true);

    // 5. Tasks & Rename
    const renamed = await callTool('rename_task', { task_id: remoteTaskId, name: '重命名后的批次' });
    expect(renamed.isError).toBe(false);
    expect(renamed.data.name).toBe('重命名后的批次');

    const taskList = await callTool('list_tasks', { group_id: 'g-1' });
    expect(taskList.data.tasks[0].name).toBe('重命名后的批次');

    const taskDetail = await callTool('get_task_detail', { task_id: remoteTaskId });
    expect(taskDetail.data.files).toHaveLength(2);
    const firstFileId = taskDetail.data.files[0].id;

    // 6. Export Excel (.xlsx), CSV (.csv), and JSON
    const xlsxPath = path.join(tempDir, 'out', '产品链接.xlsx');
    const expXlsx = await callTool('export_links', { task_id: remoteTaskId, layout: 'product', format: 'xlsx', output_path: xlsxPath });
    expect(expXlsx.isError).toBe(false);
    expect(expXlsx.data.verified).toBe(true);
    expect(expXlsx.data.image_count).toBe(2);
    const wb = new Excel.Workbook();
    await wb.xlsx.readFile(xlsxPath);
    const sheet = wb.getWorksheet('产品图片链接')!;
    expect(sheet.getRow(2).getCell(1).value).toBe('00123-测试商品');
    expect(String(sheet.getRow(2).getCell(2).value)).toContain('/img/');

    const expJson = await callTool('export_links', { task_id: remoteTaskId, layout: 'detail', format: 'json' });
    expect(expJson.isError).toBe(false);
    expect(expJson.data.rows).toHaveLength(2);

    // 7. Files search, detail & confirm-protected delete
    const fileList = await callTool('list_files', { group_id: 'g-1' });
    expect(fileList.data.total).toBe(2);

    const fileDetail = await callTool('get_file_detail', { file_id: firstFileId });
    expect(fileDetail.data.file.id).toBe(firstFileId);

    const deleteBlocked = await callTool('delete_files', { file_ids: [firstFileId], confirm: false });
    expect(deleteBlocked.isError).toBe(true);

    const deleted = await callTool('delete_files', { file_ids: [firstFileId], confirm: true });
    expect(deleted.isError).toBe(false);
    expect(deleted.data.deleted).toBe(1);

    // 8. Settings read & update
    const updSettings = await callTool('update_settings', { retries: 2, export_format: 'csv' });
    expect(updSettings.isError).toBe(false);
    const gotSettings = await callTool('get_settings');
    expect(gotSettings.data.settings.retries).toBe(2);
    expect(gotSettings.data.settings.exportFormat).toBe('csv');

    // 9. Switch to Admin & test Admin tools (groups, users, storage, audit)
    const adminLogin = await callTool('auth_session', { action: 'login', username: 'admin', password: 'Pass123456' });
    expect(adminLogin.isError).toBe(false);
    expect(adminLogin.data.user.role).toBe('admin');

    const newGroup = await callTool('manage_groups', { action: 'create', name: '新测试组' });
    expect(newGroup.isError).toBe(false);
    expect(newGroup.data.group.name).toBe('新测试组');

    const newUser = await callTool('manage_users', {
      action: 'create', username: 'beta2', display_name: '运营二号',
      password: 'Password123', role: 'employee', group_ids: ['g-1'],
      can_upload: true, can_view: true, can_export: true, can_delete: false,
    });
    expect(newUser.isError).toBe(false);
    expect(newUser.data.user.username).toBe('beta2');

    // Guard against disabling user without confirm
    const disableBlocked = await callTool('manage_users', { action: 'update', user_id: newUser.data.user.id, status: 'disabled' });
    expect(disableBlocked.isError).toBe(true);

    const storageTest = await callTool('manage_storage', { action: 'test' });
    expect(storageTest.isError).toBe(false);
    expect(storageTest.data.ok).toBe(true);

    const audit = await callTool('list_audit_logs');
    expect(audit.isError).toBe(false);
    expect(audit.data.events.length).toBeGreaterThanOrEqual(1);

    const loggedOut = await callTool('auth_session', { action: 'logout' });
    expect(loggedOut.isError).toBe(false);
    expect(loggedOut.data.ok).toBe(true);
  }, 30000);
});
