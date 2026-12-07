import {afterAll, beforeAll, expect, it} from 'vitest';
import {build} from 'esbuild';
import {Miniflare, convertV4MiniflareOptions} from 'miniflare';
import {AwsV4Signer} from 'aws4fetch';
import {createHash, randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import type {AddressInfo} from 'node:net';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {tmpdir} from 'node:os';

const accessKeyId = 'local-test', secretAccessKey = 'local-only-secret';
const original = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jwXcAAAAASUVORK5CYII=', 'base64');
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), 'yuntu-mcp-transfer-')));
const storage = createServer(async (req, res) => {
  try {
    const url = new URL(req.url!, storageBase);
    const signature = url.searchParams.get('X-Amz-Signature');
    url.searchParams.delete('X-Amz-Signature');
    const verifier = new AwsV4Signer({url:url.href, method:'PUT', accessKeyId, secretAccessKey, service:'s3', region:'auto',
      datetime:url.searchParams.get('X-Amz-Date')!, signQuery:true, headers:{'Content-Type':String(req.headers['content-type'])}});
    if (req.method !== 'PUT' || !url.pathname.startsWith('/test/images/') ||
        signature !== await verifier.signature()) { res.writeHead(403).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const bytes = Buffer.concat(chunks), key = url.pathname.slice('/test/'.length);
    puts++;
    if (!discardPut) await bucket.put(key, bytes, {httpMetadata:{contentType:req.headers['content-type']}});
    res.writeHead(200).end();
  } catch { res.writeHead(500).end(); }
});
let worker: Miniflare;
let db: Awaited<ReturnType<Miniflare['getD1Database']>>;
let bucket: Awaited<ReturnType<Miniflare['getR2Bucket']>>;
let apiBase: string, storageBase: string, puts = 0, discardPut = false;
let transferMissing: typeof import('../electron/mcp-transfer.cjs').transferMissing;

beforeAll(async () => {
  await new Promise<void>(resolve => storage.listen(0, '127.0.0.1', resolve));
  storageBase = 'http://127.0.0.1:' + (storage.address() as AddressInfo).port;
  const bundle = path.join(root, 'transfer.cjs');
  const [workerBuild] = await Promise.all([
    build({entryPoints:['server/index.ts'], bundle:true, write:false, format:'esm', platform:'browser'}),
    build({entryPoints:['electron/mcp-transfer.cjs'], outfile:bundle, bundle:true, format:'cjs', platform:'node', target:'node22'}),
  ]);
  transferMissing = createRequire(import.meta.url)(bundle).transferMissing;
  worker = new Miniflare(convertV4MiniflareOptions({
    host:'127.0.0.1', modules:true, script:workerBuild.outputFiles[0].text, compatibilityDate:'2026-10-29',
    d1Databases:['DB'], r2Buckets:['BUCKET'], bindings:{SETUP_TOKEN:'setup', CONFIG_KEY:'mcp-test-only',
      R2_ENDPOINT:storageBase, R2_BUCKET_NAME:'test', OPERATOR_CARD_ENTRY_ENABLED:'true'},
  }));
  apiBase = (await worker.ready).origin;
  db = await worker.getD1Database('DB');
  bucket = await worker.getR2Bucket('BUCKET');
  await db.exec(fs.readFileSync('server/schema.sql', 'utf8').replace(/\n/g, ' '));
  const post = (route:string, data:object, token = '') => fetch(apiBase + '/api' + route, {
    method:'POST', headers:{'Content-Type':'application/json', 'X-Device-Id':'admin', Authorization:'Bearer ' + token}, body:JSON.stringify(data),
  });
  const admin = await (await post('/setup', {setupToken:'setup', username:'admin', displayName:'Admin', password:'TestPassword123'})).json();
  expect((await post('/storage', {accessKeyId, secretAccessKey, endpoint:storageBase, bucket:'test'}, admin.token)).status).toBe(200);
});
afterAll(async () => {
  await worker?.dispose();
  storage.closeAllConnections();
  await new Promise(resolve => storage.close(resolve));
  if (path.dirname(root) === fs.realpathSync.native(tmpdir()) && path.basename(root).startsWith('yuntu-mcp-transfer-')) {
    fs.rmSync(root, {recursive:true, force:true});
  }
});

function fixture(count = 1, dataRoot = path.join(root, randomUUID()), clientTaskId = randomUUID()) {
  const jobDir = path.join(dataRoot, 'jobs', randomUUID());
  const sourceRoot = path.join(root, randomUUID());
  fs.mkdirSync(jobDir, {recursive:true});
  fs.mkdirSync(path.join(sourceRoot, '本地套图'), {recursive:true});
  const items = Array.from({length:count}, (_, i) => {
    const sku = '商品-' + i, id = String(i * 8 + 3), rel = sku + '/01.png';
    const local = path.join(sourceRoot, '本地套图', id + '.png');
    fs.writeFileSync(local, original);
    return {id, sku, slot:1, local_path:local, relative_path:rel, size:original.length, sha256:hash(original)};
  });
  const links = new Map<string,string>();
  const input = {dataRoot, jobDir, clientTaskId, batchId:'本地验收', items, onConfirmed:(id:string, url:string) => links.set(id, url),
    config:{sourceRoot, apiBase, uploadHost:new URL(storageBase).host}};
  return {input, links};
}

it('registers manifest IDs, waits for quotas, performs signed PUTs, confirms and rereads the public bytes over HTTP', async () => {
  const {input, links} = fixture(3);
  const start = puts;
  let polls = 0, taskReplies = 0;
  const tasksBefore = Number(await db.prepare('SELECT COUNT(*) n FROM tasks').first('n'));
  const exerciseWait: typeof fetch = async (request, init) => {
    const url = new URL(String(request));
    if (url.pathname === '/api/tasks' && !taskReplies++) {
      const committed = await fetch(request, init);
      await committed.arrayBuffer();
      throw Error('connection lost after task creation');
    }
    if (url.pathname.endsWith('/upload-leases')) {
      polls++;
      if (polls === 1) return Response.json({error:'待分配'}, {status:429, headers:{'Retry-After':'0.01'}});
      if (polls === 2) return Response.json({quota:0, grants:[], unavailable:[]});
    }
    return fetch(request, init);
  };
  const result = await transferMissing({...input, config:{...input.config, fetch:exerciseWait}});
  expect(taskReplies).toBe(2);
  expect(await db.prepare('SELECT COUNT(*) n FROM tasks').first('n')).toBe(tasksBefore + 1);
  expect(puts - start).toBe(3);
  expect([...links.keys()].sort()).toEqual(input.items.map(x => x.id).sort());
  for (const url of links.values()) {
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(original);
  }
  const replay = new Map<string,string>();
  expect(await transferMissing({...input, config:{...input.config, fetch:exerciseWait},
    onConfirmed:(id:string, url:string) => replay.set(id, url)})).toEqual(result);
  expect(taskReplies).toBe(2);
  expect(replay).toEqual(links);
  expect(puts - start).toBe(3);
  expect(await db.prepare('SELECT COUNT(*) n FROM files WHERE taskId=? AND status=?').bind(result.taskId, 'success').first('n')).toBe(3);
  expect(await db.prepare('SELECT COUNT(*) n FROM leases').first('n')).toBe(0);
});

it('recovers the original task and a persisted PUT after cancellation before the server confirmation', async () => {
  const {input, links} = fixture(), controller = new AbortController(), start = puts;
  const interrupt: typeof fetch = async (request, init) => {
    const response = await fetch(request, init);
    if (init?.method === 'PUT' && response.ok) controller.abort();
    return response;
  };
  await expect(transferMissing({...input, signal:controller.signal, config:{...input.config, fetch:interrupt}}))
    .rejects.toMatchObject({code:'TRANSFER_CANCELLED'});
  expect(links.size).toBe(0);
  expect(puts - start).toBe(1);
  const tasksBefore = await db.prepare('SELECT COUNT(*) n FROM tasks').first('n');
  const resumed = await transferMissing(input);
  expect(await db.prepare('SELECT COUNT(*) n FROM tasks').first('n')).toBe(tasksBefore);
  expect(puts - start).toBe(1);
  const row = await db.prepare('SELECT id,status FROM files WHERE taskId=?').bind(resumed.taskId).first<any>();
  expect(row?.status).toBe('success');
  expect(links.get('3')).toBe(apiBase + '/img/' + row?.id);
});

it('checks identical-length edits, local directory junctions, and signed storage hosts before sending any bytes', async () => {
  const {input, links} = fixture(), start = puts;
  fs.writeFileSync(input.items[0].local_path, Buffer.alloc(original.length));
  await expect(transferMissing(input)).rejects.toMatchObject({code:'SOURCE_CHANGED'});
  expect(links.size).toBe(0);
  fs.writeFileSync(input.items[0].local_path, original);
  await expect(transferMissing({...input, config:{...input.config, uploadHost:'never-contact.invalid'}}))
    .rejects.toMatchObject({code:'UNTRUSTED_UPLOAD_TARGET'});
  expect(puts - start).toBe(0);
  const outside = path.join(root, randomUUID());
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, '3.png'), original);
  const localFolder = path.dirname(input.items[0].local_path);
  fs.renameSync(localFolder, localFolder + '-saved');
  fs.symlinkSync(outside, localFolder, process.platform === 'win32' ? 'junction' : 'dir');
  await expect(transferMissing(input)).rejects.toMatchObject({code:'SOURCE_OUTSIDE_ROOT'});
  expect(puts - start).toBe(0);
  await expect(transferMissing({...input, items:[{...input.items[0], sha256:'a'.repeat(64)}]})).rejects.toMatchObject({code:'TRANSFER_CONFLICT'});
});

it('withholds a link if storage reports 200 but the Worker cannot confirm an object', async () => {
  const {input, links} = fixture();
  discardPut = true;
  try { await expect(transferMissing(input)).rejects.toMatchObject({status:409}); }
  finally { discardPut = false; }
  expect(links.size).toBe(0);
  await transferMissing(input);
  expect(links.size).toBe(1);
});

it('atomically shares one enrollment across independent jobs and isolates another MCP data root', async () => {
  const dataRoot = path.join(root, randomUUID());
  const before = Number(await db.prepare('SELECT COUNT(*) n FROM mockup_devices').first('n'));
  const a = fixture(1, dataRoot), b = fixture(1, dataRoot);
  const [first, second] = await Promise.all([transferMissing(a.input), transferMissing(b.input)]);
  expect(first.taskId).not.toBe(second.taskId);
  expect(await db.prepare('SELECT COUNT(*) n FROM mockup_devices').first('n')).toBe(before + 1);
  const c = fixture(1, undefined, a.input.clientTaskId);
  expect((await transferMissing(c.input)).taskId).not.toBe(first.taskId);
  expect(await db.prepare('SELECT COUNT(*) n FROM mockup_devices').first('n')).toBe(before + 2);
});

it('renews an expired session with the same device and exposes denied permissions without transmitting files', async () => {
  const first = fixture(), second = fixture(1, first.input.dataRoot);
  const {taskId} = await transferMissing(first.input);
  const device = await db.prepare('SELECT deviceId FROM mockup_device_tasks WHERE taskId=?').bind(taskId).first('deviceId');
  await db.prepare('UPDATE sessions SET expiresAt=0 WHERE deviceId=?').bind(device).run();
  const next = await transferMissing(second.input);
  expect(await db.prepare('SELECT deviceId FROM mockup_device_tasks WHERE taskId=?').bind(next.taskId).first('deviceId')).toBe(device);
  const denied = fixture(1, first.input.dataRoot), start = puts;
  await db.prepare("UPDATE groups SET status='disabled' WHERE id='mockup-carousel'").run();
  try { await expect(transferMissing(denied.input)).rejects.toMatchObject({code:'AUTH_REQUIRED', status:403}); }
  finally { await db.prepare("UPDATE groups SET status='active' WHERE id='mockup-carousel'").run(); }
  expect(puts - start).toBe(0);
});
