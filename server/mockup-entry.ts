import {sha} from './auth';
import type {User} from './index';
import {operatorEntryEnabled, operatorEntryThrottled} from './operator-entry';

export const PSD_USER = 'mockup-psd';
export const PSD_GROUP = 'mockup-carousel';
type Fail = (status:number, message:string) => never;

// The installed client keeps its random device proof private. An operator card or a
// published workbook cannot be used to take over a previously enrolled device.
export async function mockupEntry(env:Env, request:Request, device:string, proof:unknown, fail:Fail) {
  if (!operatorEntryEnabled(env)) fail(404, '入口未启用');
  if (!device || device !== request.headers.get('X-Device-Id') || typeof proof !== 'string' ||
      !/^[a-f0-9]{64}$/.test(proof)) return fail(400, '工作台设备身份无效');
  if (await operatorEntryThrottled(env.DB, request, device)) fail(429, '进入尝试过多，请稍后重试');
  // Bootstrap only after company setup. Later logins respect account, group and permission changes.
  if (!await env.DB.prepare('SELECT 1 FROM users WHERE id=? OR username=?').bind(PSD_USER, PSD_USER).first()) {
    if (!await env.DB.prepare("SELECT 1 FROM users WHERE role='admin' LIMIT 1").first()) fail(403, '系统尚未初始化');
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO groups(id,name,status,createdAt) VALUES(?,'PSD 套图','active',?)").bind(PSD_GROUP, now),
      env.DB.prepare(`INSERT OR IGNORE INTO users(id,username,displayName,role,status,passwordHash,mustChangePassword,permissions,createdAt)
        VALUES(?,?,'PSD 套图','employee','active','!',0,?,?)`)
        .bind(PSD_USER, PSD_USER, JSON.stringify({upload:true,view:false,export:false,delete:false}), now),
      env.DB.prepare('INSERT OR IGNORE INTO user_groups(userId,groupId) SELECT id,? FROM users WHERE id=? AND username=? AND role=\'employee\'')
        .bind(PSD_GROUP, PSD_USER, PSD_USER),
    ]);
  }
  const operator = await env.DB.prepare(`SELECT u.* FROM users u
    JOIN user_groups ug ON ug.userId=u.id JOIN groups g ON g.id=ug.groupId
    WHERE u.id=? AND u.username=? AND u.role='employee' AND u.status='active'
    AND g.id=? AND g.status='active' AND json_extract(u.permissions,'$.upload')=1`)
    .bind(PSD_USER, PSD_USER, PSD_GROUP).first<User>();
  if (!operator) return fail(403, 'PSD 套图专用账号尚未启用');
  const digest = await sha(proof);
  const access = await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO mockup_devices(id,proofHash) VALUES(?,?)').bind(device, digest),
    env.DB.prepare('SELECT 1 FROM mockup_devices WHERE id=? AND proofHash=?').bind(device, digest),
  ]);
  if (!access[1].results.length) return fail(403, '工作台设备凭据不匹配');
  return operator;
}

export async function checkMockupScope(db:D1Database, device:string, path:string, method:string,
                                      body:Record<string,unknown>, fail:Fail) {
  if (path==='/api/uploads/activity' && method==='POST') return;
  if (path==='/api/tasks' && method==='POST' && body.sourceClient==='mockup' && body.groupId===PSD_GROUP) return;
  const task = path.match(/^\/api\/tasks\/([^/]+)(?:\/(?:files|upload-leases|confirm-uploads|packs))?$/);
  if (task && await db.prepare('SELECT 1 FROM mockup_device_tasks WHERE taskId=? AND deviceId=?')
      .bind(task[1], device).first()) return;
  const file = path.match(/^\/api\/files\/([^/]+)(?:\/(?:lease|complete|release|fail))?$/);
  if (file && await db.prepare('SELECT 1 FROM files f JOIN mockup_device_tasks t ON t.taskId=f.taskId WHERE f.id=? AND t.deviceId=?')
      .bind(file[1], device).first()) return;
  return fail(403, '只能访问本工作台的套图上传任务');
}
