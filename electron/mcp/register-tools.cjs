'use strict';

const { z } = require('zod/v4');
const { exportLinks } = require('./export-service.cjs');

const ALL_TOOL_NAMES = [
  // System & Auth
  'get_capabilities',
  'list_operators',
  'auth_session',
  // General Upload Workbench
  'scan_upload_sources',
  'create_upload_job',
  'list_upload_jobs',
  'get_upload_job',
  'control_upload_job',
  // Legacy PSD Backup Upload (1.5.2 compatible)
  'submit_upload',
  'get_upload',
  'control_upload',
  // Tasks & Records
  'list_tasks',
  'get_task_detail',
  'rename_task',
  // Files Management
  'list_files',
  'get_file_detail',
  'delete_files',
  // Link Export
  'export_links',
  // Settings & Storage
  'get_settings',
  'update_settings',
  'manage_storage',
  // Accounts & Audit (Admin)
  'manage_groups',
  'manage_users',
  'list_audit_logs',
];

function registerAllTools({ server, runtime, dataRoot, version, apiClient, generalUploads, psdJobs, config }) {
  function register(name, description, inputSchema, run, annotations = {}) {
    server.registerTool(name, { description, inputSchema, annotations }, async args => {
      try {
        const result = await runtime.run(() => run(args || {}));
        const structured = (result && typeof result === 'object' && !Array.isArray(result))
          ? result
          : { result };
        return {
          structuredContent: structured,
          content: [{ type: 'text', text: JSON.stringify(structured) }],
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: 'text', text: String(error?.message || error) }],
        };
      }
    });
  }

  const uuidSchema = z.string().regex(/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i, '必须为标准 UUID');

  // 1. Capabilities & Health
  register(
    'get_capabilities',
    '检查本机云图 MCP 版本、服务端健康与存储状态、当前登录账号、独立设备范围及全部可用工具清单。',
    {},
    async () => {
      let service;
      try {
        const health = await apiClient.health();
        service = {
          reachable: true,
          workbench_version: health.version ?? null,
          initialized: health.initialized === true,
          storage_ready: health.storageReady === true,
          operator_entry_enabled: health.operatorEntryEnabled === true,
          batch_upload: health.batchUpload === true,
          packed_upload: health.packedUpload === true,
          mockup_upload: health.mockupUpload === true,
          limits: health.limits ?? null,
          upload_available: health.ok === true && health.initialized === true && health.storageReady === true &&
            health.operatorEntryEnabled === true && health.mockupUpload === true,
        };
      } catch (error) {
        service = { reachable: false, upload_available: false, error: error.message };
      }
      return {
        workbench_version: version,
        schema_version: 2,
        data_root: dataRoot,
        clients_supported: ['antigravity', 'codex'],
        account_scope: { account: 'mockup-psd', group: 'mockup-carousel' },
        general_session: apiClient.getSavedSession() || { authenticated: false },
        tools: ALL_TOOL_NAMES,
        service: { api_base: config.apiBase, ...service },
      };
    },
    { readOnlyHint: true, openWorldHint: true },
  );

  // 2. Operator Cards Status
  register(
    'list_operators',
    '查询 alpha / beta / gamma / delta 四个操作员卡片的在线设备数、上传占用路数及公司全局 20 路占用状态。',
    {},
    () => apiClient.operatorStatus(),
    { readOnlyHint: true, openWorldHint: true },
  );

  // 3. Authentication & Session
  register(
    'auth_session',
    '管理云图工作台会话：查询当前账号(status)、操作员免密进入(enter_operator)、账密登录(login)、切换默认业务账号(set_default_group)、退出登录(logout)、首次初始化管理员(setup_admin)、修改密码(change_password)。',
    {
      action: z.enum(['status', 'enter_operator', 'login', 'set_default_group', 'logout', 'setup_admin', 'change_password'])
        .describe('会话操作类型'),
      username: z.string().min(1).max(80).optional()
        .describe('用户名：enter_operator 时填 alpha/beta/gamma/delta；login 或 setup_admin 时填登录名'),
      password: z.string().min(1).max(128).optional()
        .describe('密码：login 或 setup_admin 时必填'),
      display_name: z.string().min(1).max(80).optional()
        .describe('管理员姓名：仅 setup_admin 时必填'),
      setup_token: z.string().min(1).max(200).optional()
        .describe('初始化引导令牌：仅 setup_admin 时必填'),
      group_id: z.string().min(1).max(120).optional()
        .describe('默认业务账号 ID：仅 set_default_group 时必填'),
      old_password: z.string().min(1).max(128).optional()
        .describe('原密码：仅 change_password 时必填'),
      new_password: z.string().min(8).max(128).optional()
        .describe('新密码（8-128位）：仅 change_password 时必填'),
      confirm: z.boolean().optional()
        .describe('执行 change_password 或 setup_admin 时必须显式传 true 确认'),
    },
    async args => {
      switch (args.action) {
        case 'status':
          return apiClient.me();
        case 'enter_operator':
          if (!args.username) throw Error('enter_operator 需要提供 username（如 alpha/beta/gamma/delta）');
          return apiClient.enterOperator(args.username);
        case 'login':
          if (!args.username || !args.password) throw Error('login 需要提供 username 和 password');
          return apiClient.login(args.username, args.password);
        case 'set_default_group':
          if (!args.group_id) throw Error('set_default_group 需要提供 group_id');
          return apiClient.setDefaultGroup(args.group_id);
        case 'logout':
          return apiClient.logout();
        case 'setup_admin':
          if (args.confirm !== true) throw Error('初始化首位管理员需显式传入 confirm: true');
          if (!args.setup_token || !args.username || !args.display_name || !args.password) {
            throw Error('setup_admin 需要提供 setup_token、username、display_name 和 password');
          }
          return apiClient.setupAdmin({
            setupToken: args.setup_token,
            username: args.username,
            displayName: args.display_name,
            password: args.password,
          });
        case 'change_password':
          if (args.confirm !== true) throw Error('修改密码需显式传入 confirm: true');
          if (!args.old_password || !args.new_password) throw Error('change_password 需要提供 old_password 和 new_password');
          return apiClient.changePassword(args.old_password, args.new_password);
      }
    },
    { destructiveHint: false, openWorldHint: true },
  );

  // 4. Scan Upload Sources
  register(
    'scan_upload_sources',
    '预检本地图片文件或文件夹，统计合法图片（JPG/PNG/WebP，单图 <=50MB）、总大小、20,000 张分批计划与去重数，不触发上传。',
    {
      paths: z.array(z.string().min(1)).min(1).max(200)
        .describe('本地图片文件或文件夹的绝对路径列表'),
      recurse: z.boolean().optional().describe('是否递归扫描子文件夹，默认 true'),
      check_duplicates: z.boolean().optional().describe('是否按相对路径+文件名+大小去重，默认 true'),
    },
    async args => {
      const scanned = await generalUploads().scanSources({
        paths: args.paths,
        recurse: args.recurse ?? true,
        checkDuplicates: args.check_duplicates ?? true,
      });
      const { groups: _omit, ...summary } = scanned;
      return summary;
    },
    { readOnlyHint: true },
  );

  // 5. Create General Upload Job
  register(
    'create_upload_job',
    '提交本地文件或文件夹到云图通用上传队列并在后台进程自动上传（支持 20 路动态并发、大目录按 20,000 张分批与断点续传）。需先登录。',
    {
      paths: z.array(z.string().min(1)).min(1).max(200)
        .describe('本地图片文件或文件夹的绝对路径列表'),
      group_id: z.string().min(1).max(120).optional()
        .describe('目标业务账号 ID；留空则使用当前会话默认业务账号'),
      name: z.string().min(1).max(180).optional()
        .describe('上传任务名称；留空则按首个目录/文件名自动命名'),
      recurse: z.boolean().optional().describe('是否递归子文件夹，默认 true'),
      check_duplicates: z.boolean().optional().describe('是否检查并跳过重复图片，默认 true'),
      compress_png: z.boolean().optional().describe('是否将不透明 PNG 压缩转为 JPG 后上传（原图不改），默认 false'),
      jpeg_quality: z.number().int().min(80).max(95).optional().describe('压缩 JPG 质量（80-95），默认 90'),
      request_id: uuidSchema.optional().describe('幂等请求 UUID，重传相同 request_id 会复用原任务'),
    },
    args => generalUploads().createJob({
      paths: args.paths,
      groupId: args.group_id,
      name: args.name,
      recurse: args.recurse ?? true,
      checkDuplicates: args.check_duplicates ?? true,
      compressPng: args.compress_png ?? false,
      jpegQuality: args.jpeg_quality ?? 90,
      requestId: args.request_id,
    }),
    { destructiveHint: false, idempotentHint: true, openWorldHint: true },
  );

  // 6. List Local General Upload Jobs
  register(
    'list_upload_jobs',
    '列出本机 MCP 通用上传队列中的任务（含进度、成功/失败数与云端 task_id）。',
    {
      limit: z.number().int().min(1).max(100).optional().describe('返回条数，默认 20'),
      status: z.enum(['queued', 'starting', 'running', 'pausing', 'paused', 'completed', 'partial', 'failed', 'cancelling', 'cancelled'])
        .optional().describe('按任务状态筛选'),
    },
    args => generalUploads().listJobs({ limit: args.limit, status: args.status }),
    { readOnlyHint: true },
  );

  // 7. Get General Upload Job Detail
  register(
    'get_upload_job',
    '按 job_id 或 request_id 查询本机通用上传任务的实时进度、云端 task_id、失败明细与已确认链接样本；中断的后台进程会自动续跑。',
    {
      job_id: uuidSchema.optional().describe('通用上传任务 ID'),
      request_id: uuidSchema.optional().describe('提交时传入的幂等请求 UUID'),
    },
    args => generalUploads().getJob(args.job_id, args.request_id),
    { destructiveHint: false, idempotentHint: true },
  );

  // 8. Control General Upload Job
  register(
    'control_upload_job',
    '控制本机通用上传任务：暂停(pause)、恢复(resume)、仅重试失败图片(retry_failed)、取消任务(cancel)。',
    {
      job_id: uuidSchema.describe('通用上传任务 ID'),
      action: z.enum(['pause', 'resume', 'retry_failed', 'cancel']).describe('控制操作'),
    },
    args => generalUploads().controlJob(args.job_id, args.action),
    { destructiveHint: false, idempotentHint: true },
  );

  // 9-11. Legacy PSD Backup Upload Tools (100% compatible with 1.5.2)
  register(
    'submit_upload',
    '【PSD 套图备用补传】提交已停止原上传且已移交的完整逐图清单，校验已有链接，只上传缺项。技术重试用原 request_id。',
    {
      manifest_path: z.string().min(1).describe('批次交接 JSON 的绝对路径'),
      request_id: uuidSchema.describe('登记的请求 UUID'),
    },
    args => psdJobs().submit(args.manifest_path, args.request_id),
    { destructiveHint: false, idempotentHint: true, openWorldHint: true },
  );

  register(
    'get_upload',
    '【PSD 套图备用补传】按 upload_id 查原任务进度、失败原因及交付路径。若提交回执丢失，可单独传原 request_id。中断的后台进程可据此续跑。',
    {
      upload_id: uuidSchema.optional().describe('云图补传任务号'),
      request_id: uuidSchema.optional().describe('登记的请求 UUID'),
    },
    args => psdJobs().get(args.upload_id, args.request_id),
    { destructiveHint: false, idempotentHint: true },
  );

  register(
    'control_upload',
    '【PSD 套图备用补传】按任务号暂停云图补传或恢复已暂停的任务。',
    {
      upload_id: uuidSchema.describe('云图补传任务号'),
      action: z.enum(['pause', 'resume']).describe('暂停或恢复'),
    },
    args => psdJobs().control(args.upload_id, args.action),
    { destructiveHint: false, idempotentHint: true },
  );

  // 12. List Cloud Tasks
  register(
    'list_tasks',
    '查询云端历史上传记录列表，支持按业务账号、名称关键字、状态、最近天数与页码筛选。',
    {
      group_id: z.string().min(1).max(120).optional().describe('业务账号 ID'),
      search: z.string().max(200).optional().describe('任务名称搜索关键字'),
      status: z.enum(['pending', 'uploading', 'success', 'partial', 'failed']).optional().describe('任务状态筛选'),
      days: z.number().int().min(1).max(365).optional().describe('查询最近天数（1-365），默认 7'),
      page: z.number().int().min(1).optional().describe('页码（每页 50 条），默认 1'),
    },
    args => apiClient.request('/tasks', {
      query: {
        groupId: args.group_id,
        search: args.search,
        status: args.status,
        days: args.days,
        page: args.page,
      },
    }),
    { readOnlyHint: true, openWorldHint: true },
  );

  // 13. Get Cloud Task Detail
  register(
    'get_task_detail',
    '查询单个云端上传任务的详情及逐张图片明细（含状态、报错原因、公开链接），支持 cursor / limit 游标分页。',
    {
      task_id: z.string().min(1).max(120).describe('云端任务 ID'),
      limit: z.number().int().min(1).max(500).optional().describe('每页图片数（1-500），建议传 100'),
      cursor: z.string().max(200).optional().describe('上一页返回的 nextCursor'),
    },
    args => apiClient.request(`/tasks/${encodeURIComponent(args.task_id)}`, {
      query: { limit: args.limit, cursor: args.cursor },
    }),
    { readOnlyHint: true, openWorldHint: true },
  );

  // 14. Rename Cloud Task
  register(
    'rename_task',
    '重命名指定的云端上传任务（需具备该业务组上传权限，且为任务所有者或管理员）。',
    {
      task_id: z.string().min(1).max(120).describe('云端任务 ID'),
      name: z.string().min(1).max(200).describe('新的任务名称'),
    },
    args => apiClient.request(`/tasks/${encodeURIComponent(args.task_id)}`, {
      method: 'PATCH',
      body: { name: args.name },
    }),
    { destructiveHint: false, idempotentHint: true, openWorldHint: true },
  );

  // 15. List Files
  register(
    'list_files',
    '在文件管理中按业务账号、文件名/目录关键字、状态与页码搜索已上传图片（每页 100 条）。',
    {
      group_id: z.string().min(1).max(120).optional().describe('业务账号 ID'),
      search: z.string().max(200).optional().describe('按文件名或相对目录模糊搜索'),
      status: z.enum(['success', 'pending', 'uploading', 'failed', 'expired', 'deleted']).optional().describe('文件状态筛选'),
      page: z.number().int().min(1).optional().describe('页码，默认 1'),
    },
    args => apiClient.request('/files', {
      query: {
        groupId: args.group_id,
        search: args.search,
        status: args.status,
        page: args.page,
      },
    }),
    { readOnlyHint: true, openWorldHint: true },
  );

  // 16. Get File Detail
  register(
    'get_file_detail',
    '查看单张图片的元数据、所属业务组、状态、7 天到期时间及公开访问链接。',
    {
      file_id: z.string().min(1).max(120).describe('云端文件 ID'),
    },
    args => apiClient.request(`/files/${encodeURIComponent(args.file_id)}`),
    { readOnlyHint: true, openWorldHint: true },
  );

  // 17. Delete Files
  register(
    'delete_files',
    '批量删除 1 至 100 张已上传图片（删除后公开链接将立即失效，不可恢复）。必须显式传入 confirm: true。',
    {
      file_ids: z.array(z.string().min(1).max(120)).min(1).max(100).describe('待删除的文件 ID 列表（1-100 个）'),
      confirm: z.boolean().describe('必须为 true 以确认执行不可逆删除'),
    },
    args => {
      if (args.confirm !== true) throw Error('删除图片不可恢复，必须显式传入 confirm: true');
      return apiClient.request('/files/delete', {
        method: 'POST',
        body: { ids: args.file_ids },
      });
    },
    { destructiveHint: true, openWorldHint: true },
  );

  // 18. Export Links
  register(
    'export_links',
    '按完整快照与一致性校验导出成功且未过期的图片链接。支持按产品每文件夹一行(product，自然排序且保留前导零)或逐张明细(detail)，支持输出 xlsx / csv / json。',
    {
      task_id: z.string().min(1).max(120).optional().describe('按单个任务导出'),
      group_id: z.string().min(1).max(120).optional().describe('按业务账号导出（与 task_id 二选一，或配合 file_ids）'),
      file_ids: z.array(z.string().min(1).max(120)).max(1000).optional().describe('仅导出指定文件 ID 列表'),
      layout: z.enum(['product', 'detail']).optional().describe('表格布局：product（按产品一行一套图）或 detail（逐张明细），默认 product'),
      format: z.enum(['xlsx', 'csv', 'json']).optional().describe('输出格式：xlsx、csv 或 json，默认 xlsx'),
      sort: z.enum(['name', 'createdAt']).optional().describe('detail 布局下的排序方式：name 或 createdAt，默认 name'),
      output_path: z.string().min(1).optional().describe('本地保存绝对路径；xlsx/csv 留空时自动保存到 MCP 数据目录 exports/ 下'),
    },
    args => exportLinks(apiClient, {
      dataRoot,
      taskId: args.task_id,
      groupId: args.group_id,
      fileIds: args.file_ids,
      layout: args.layout ?? 'product',
      format: args.format ?? 'xlsx',
      sort: args.sort ?? 'name',
      outputPath: args.output_path,
    }),
    { destructiveHint: false, openWorldHint: true },
  );

  // 19. Get Settings
  register(
    'get_settings',
    '获取当前账号的上传偏好、导出偏好以及公司 Cloudflare R2 存储连接摘要。',
    {},
    () => apiClient.request('/settings'),
    { readOnlyHint: true, openWorldHint: true },
  );

  // 20. Update Settings
  register(
    'update_settings',
    '更新当前账号的上传与导出偏好设置（自动重试次数、子目录扫描、去重检查、PNG 压缩、JPEG 质量、完成通知、默认导出格式与排序）。',
    {
      retries: z.number().int().min(0).max(5).optional().describe('自动重试次数（0-5）'),
      scan_subfolders: z.boolean().optional().describe('是否扫描子文件夹'),
      check_duplicates: z.boolean().optional().describe('上传前是否检查重复'),
      compress_png: z.boolean().optional().describe('上传前是否压缩不透明 PNG'),
      jpeg_quality: z.number().int().min(80).max(95).optional().describe('压缩 JPG 质量（80-95）'),
      notify: z.boolean().optional().describe('上传完成后是否发送通知'),
      export_format: z.enum(['xlsx', 'csv']).optional().describe('默认导出格式'),
      sort: z.enum(['name', 'size', 'createdAt']).optional().describe('默认链接排序方式'),
    },
    args => {
      const settings = {};
      if (args.retries !== undefined) settings.retries = args.retries;
      if (args.scan_subfolders !== undefined) settings.scanSubfolders = args.scan_subfolders;
      if (args.check_duplicates !== undefined) settings.checkDuplicates = args.check_duplicates;
      if (args.compress_png !== undefined) settings.compressPng = args.compress_png;
      if (args.jpeg_quality !== undefined) settings.jpegQuality = args.jpeg_quality;
      if (args.notify !== undefined) settings.notify = args.notify;
      if (args.export_format !== undefined) settings.exportFormat = args.export_format;
      if (args.sort !== undefined) settings.sort = args.sort;
      if (!Object.keys(settings).length) throw Error('请至少提供一个要修改的设置项');
      return apiClient.request('/settings', { method: 'PATCH', body: { settings } });
    },
    { destructiveHint: false, idempotentHint: true, openWorldHint: true },
  );

  // 21. Manage R2 Storage (Admin)
  register(
    'manage_storage',
    '【管理员】测试 Cloudflare R2 存储连接(test) 或保存新的 R2 访问密钥配置(configure，需显式 confirm: true)。',
    {
      action: z.enum(['test', 'configure']).describe('test 测试直传和桶绑定；configure 更新 R2 凭据'),
      endpoint: z.string().min(1).max(300).optional().describe('R2 端点 URL（configure 时必填，需与部署配置一致）'),
      bucket: z.string().min(1).max(120).optional().describe('R2 存储桶名（configure 时必填）'),
      access_key_id: z.string().min(1).max(200).optional().describe('R2 Access Key ID（configure 时必填）'),
      secret_access_key: z.string().min(1).max(300).optional().describe('R2 Secret Access Key（configure 时必填）'),
      confirm: z.boolean().optional().describe('configure 操作必须传 true 确认'),
    },
    args => {
      if (args.action === 'test') {
        return apiClient.request('/storage/test', { method: 'POST', body: {}, timeoutMs: 25000 });
      }
      if (args.confirm !== true) throw Error('修改公司存储凭据必须显式传入 confirm: true');
      if (!args.endpoint || !args.bucket || !args.access_key_id || !args.secret_access_key) {
        throw Error('configure 需要提供 endpoint、bucket、access_key_id 和 secret_access_key');
      }
      return apiClient.request('/storage', {
        method: 'POST',
        body: {
          endpoint: args.endpoint,
          bucket: args.bucket,
          accessKeyId: args.access_key_id,
          secretAccessKey: args.secret_access_key,
        },
      });
    },
    { destructiveHint: true, openWorldHint: true },
  );

  // 22. Manage Business Groups
  register(
    'manage_groups',
    '查询业务账号列表(list，所有登录用户可用)；新建业务账号(create) 或修改名称/启停状态(update)（管理员可用）。',
    {
      action: z.enum(['list', 'create', 'update']).describe('操作类型'),
      group_id: z.string().min(1).max(120).optional().describe('业务账号 ID（update 时必填）'),
      name: z.string().min(1).max(100).optional().describe('业务账号名称（create 时必填，update 时可选）'),
      status: z.enum(['active', 'disabled']).optional().describe('业务账号状态（update 时可选）'),
    },
    args => {
      if (args.action === 'list') return apiClient.request('/groups');
      if (args.action === 'create') {
        if (!args.name) throw Error('create 需要提供业务账号名称 name');
        return apiClient.request('/groups', { method: 'POST', body: { name: args.name } });
      }
      if (!args.group_id) throw Error('update 需要提供 group_id');
      const body = {};
      if (args.name !== undefined) body.name = args.name;
      if (args.status !== undefined) body.status = args.status;
      return apiClient.request(`/groups/${encodeURIComponent(args.group_id)}`, { method: 'PATCH', body });
    },
    { destructiveHint: false, openWorldHint: true },
  );

  // 23. Manage Users (Admin)
  register(
    'manage_users',
    '【管理员】查询员工列表(list)、新增员工/管理员(create) 或编辑员工信息/角色/启停状态/业务组绑定/权限/重置密码(update)。',
    {
      action: z.enum(['list', 'create', 'update']).describe('操作类型'),
      user_id: z.string().min(1).max(120).optional().describe('员工 ID（update 时必填）'),
      username: z.string().min(1).max(80).optional().describe('登录用户名（create 时必填）'),
      display_name: z.string().min(1).max(80).optional().describe('员工姓名（create 时必填）'),
      password: z.string().min(8).max(128).optional().describe('初始密码或重置密码（8-128位；create 时必填）'),
      role: z.enum(['employee', 'admin']).optional().describe('角色：employee 或 admin'),
      status: z.enum(['active', 'disabled']).optional().describe('状态：active 或 disabled'),
      group_ids: z.array(z.string().min(1).max(120)).max(100).optional().describe('可访问的业务账号 ID 列表'),
      can_upload: z.boolean().optional().describe('上传图片权限'),
      can_view: z.boolean().optional().describe('查看本组文件权限'),
      can_export: z.boolean().optional().describe('导出链接权限'),
      can_delete: z.boolean().optional().describe('删除文件权限'),
      confirm: z.boolean().optional().describe('禁用账号或重置密码时必须传 true 确认'),
    },
    args => {
      if (args.action === 'list') return apiClient.request('/users');
      const hasPerm = args.can_upload !== undefined || args.can_view !== undefined ||
        args.can_export !== undefined || args.can_delete !== undefined;
      const permissionsObj = hasPerm
        ? {
            upload: args.can_upload === true,
            view: args.can_view === true,
            export: args.can_export === true,
            delete: args.can_delete === true,
          }
        : undefined;
      if (args.action === 'create') {
        if (!args.username || !args.display_name || !args.password) {
          throw Error('create 需要提供 username、display_name 和 password');
        }
        return apiClient.request('/users', {
          method: 'POST',
          body: {
            username: args.username,
            displayName: args.display_name,
            password: args.password,
            role: args.role ?? 'employee',
            status: args.status ?? 'active',
            groupIds: args.group_ids ?? [],
            permissions: permissionsObj ?? { upload: true, view: true, export: true, delete: false },
          },
        });
      }
      if (!args.user_id) throw Error('update 需要提供 user_id');
      if ((args.status === 'disabled' || args.password !== undefined) && args.confirm !== true) {
        throw Error('禁用员工账号或重置密码必须显式传入 confirm: true');
      }
      const body = {};
      if (args.username !== undefined) body.username = args.username;
      if (args.display_name !== undefined) body.displayName = args.display_name;
      if (args.password !== undefined) body.password = args.password;
      if (args.role !== undefined) body.role = args.role;
      if (args.status !== undefined) body.status = args.status;
      if (args.group_ids !== undefined) body.groupIds = args.group_ids;
      if (permissionsObj !== undefined) body.permissions = permissionsObj;
      return apiClient.request(`/users/${encodeURIComponent(args.user_id)}`, { method: 'PATCH', body });
    },
    { destructiveHint: true, openWorldHint: true },
  );

  // 24. Audit Logs (Admin)
  register(
    'list_audit_logs',
    '【管理员】查询云图工作台最近 200 条操作审计日志。',
    {},
    () => apiClient.request('/audit'),
    { readOnlyHint: true, openWorldHint: true },
  );
}

module.exports = { registerAllTools, ALL_TOOL_NAMES };
