import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { openJobs } = require('../electron/mcp-jobs.cjs');
const { loadHandoff, prepareRows } = require('../electron/mcp-handoff.cjs');
const Excel = require('exceljs');
const sharp = require('sharp');
const origin = 'https://unit.invalid';

describe('云图 MCP 批次接管', () => {
  let directory: string, manifestPath: string;
  let manifest: any;
  const claims: Array<[string, string]> = [];
  const stores: any[] = [];
  function connect(transferMissing: any, verifyLink = async () => true) {
    const store = openJobs({
      dataRoot: path.join(directory, 'state'), config: { apiBase: origin },
      launch: (id: string, token: string) => claims.push([id, token]), verifyLink, transferMissing
    });
    stores.push(store);
    return store;
  }
  async function save() { await fs.writeFile(manifestPath, JSON.stringify(manifest)); }
  beforeEach(async () => {
    claims.length = 0;
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'yuntu-mcp-jobs-'));
    const root = path.join(directory, '成品图');
    await fs.mkdir(root);
    manifestPath = path.join(directory, '云图接管清单.json');
    const results = [];
    for (const [index, slot] of [1, 4, 7].entries()) {
      const filename = '成品 ' + slot + '.jpg';
      const bytes = await sharp({ create: { width: 5, height: 4, channels: 3,
        background: { r: slot * 20, g: 12, b: 43 } } }).jpeg().toBuffer();
      const local = path.join(root, filename);
      await fs.writeFile(local, bytes);
      results.push({ sku: 'HTC-0042', slot, relative_path: filename, local_path: local,
        sha256: createHash('sha256').update(bytes).digest('hex'), url: index === 0 ? origin + '/img/original' : null });
    }
    manifest = { schema_version: 1, batch_id: randomUUID(), output_root: root, image_count: results.length,
      upload: 'failed', render: 'done', handoff_state: 'released', results };
    await save();
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    for (const store of stores.splice(0)) store.close();
    await fs.rm(directory, { recursive: true, force: true });
  });

  it('重连复用任务和已确认链接，按稀疏图位交付并保护其它批次', async () => {
    const remote = new Map<string, string>();
    let first = true;
    const writes: string[] = [];
    const transfer = async ({ items, onConfirmed }: any) => {
      expect(items.map((r: any) => r.slot)).toEqual([4, 7]);
      for (const row of items) {
        if (!remote.has(row.id)) {
          writes.push(row.id);
          remote.set(row.id, origin + '/img/repair-' + row.id);
        }
        onConfirmed(row.id, remote.get(row.id));
        if (first) { first = false; throw Object.assign(Error('测试网络中断'), { retryable: true }); }
      }
    };
    const a = connect(transfer), b = connect(transfer);
    const key = randomUUID();
    const [one, two] = await Promise.all([a.submit(manifestPath, key), b.submit(manifestPath, randomUUID())]);
    expect(one.upload_id).toBe(two.upload_id);
    expect(b.get(undefined, key).upload_id).toBe(one.upload_id);
    expect(claims).toHaveLength(1);
    await a.run(...claims.shift()!);
    expect(b.get(one.upload_id)).toMatchObject({ status: 'failed', confirmed_count: 2, reused_count: 1, uploaded_count: 1 });
    expect(claims).toHaveLength(0);
    await b.submit(manifestPath, key);
    await b.run(...claims.shift()!);
    const done = a.get(one.upload_id);
    expect(done).toMatchObject({ status: 'completed', ready_to_fill: true, reused_count: 1, uploaded_count: 2, confirmed_count: 3 });
    expect(writes).toEqual(['2', '3']);
    const records = JSON.parse(await fs.readFile(done.manifest_path, 'utf8')).results;
    expect(records.map((r: any) => [r.slot, r.source])).toEqual([[1, 'taotu'], [4, 'yuntu'], [7, 'yuntu']]);
    const book = new Excel.Workbook();
    await book.xlsx.readFile(done.workbook_path);
    const row = book.worksheets[0].getRow(2);
    expect([1, 2, 3, 4, 5, 8].map(i => row.getCell(i).value)).toEqual([
      'HTC-0042', origin + '/img/original', null, null, origin + '/img/repair-2', origin + '/img/repair-3'
    ]);
    expect((await b.submit(manifestPath, key)).upload_id).toBe(done.upload_id);
    manifest.batch_id = randomUUID();
    await save();
    await expect(a.submit(manifestPath, key)).rejects.toThrow('另一批');
  });

  it('拒绝未交接、人为暂停、错账号、重复图位和目录外文件', async () => {
    const original = structuredClone(manifest);
    for (const edit of [
      (m: any) => m.handoff_state = 'observing',
      (m: any) => m.upload = 'paused',
      (m: any) => m.source_scope = { group_id: 'unrelated' },
      (m: any) => m.results[1].slot = 1,
      (m: any) => m.results[1].local_path = path.join(directory, '其它.jpg'),
      (m: any) => m.results[0].url = 'https://another.invalid/img/bad',
      (m: any) => m.image_count++
    ]) {
      manifest = structuredClone(original);
      edit(manifest);
      await save();
      await expect(loadHandoff(manifestPath, origin)).rejects.toThrow();
    }
  });

  it('在后台上传前核对文件哈希，暂停后重复提交或查询均保持暂停', async () => {
    let sent = false;
    const a = connect(async () => { sent = true; });
    const key = randomUUID();
    const job = await a.submit(manifestPath, key);
    expect(a.control(job.upload_id, 'pause').status).toBe('paused');
    await a.run(...claims.shift()!);
    expect((await a.submit(manifestPath, key)).status).toBe('paused');
    expect(a.get(job.upload_id).status).toBe('paused');
    expect(claims.length).toBe(0);
    await fs.appendFile(manifest.results[1].local_path, 'changed');
    a.control(job.upload_id, 'resume');
    await a.run(...claims.shift()!);
    expect(a.get(job.upload_id)).toMatchObject({ status: 'failed', confirmed_count: 0, ready_to_fill: false });
    expect(a.get(job.upload_id).error).toContain('SHA-256');
    expect(sent).toBe(false);
  });

  it('正在传图时暂停会保存已收到的回执，查询不启动第二个工作者', async () => {
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const a = connect(async ({ signal, items, onConfirmed }: any) => {
      onConfirmed(items[0].id, origin + '/img/active-first');
      markStarted();
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    });
    const job = await a.submit(manifestPath, randomUUID());
    const run = a.run(...claims.shift()!);
    await started;
    expect(a.get(job.upload_id)).toMatchObject({ status: 'running', confirmed_count: 2 });
    expect(a.control(job.upload_id, 'pause').status).toBe('pausing');
    await run;
    expect(a.get(job.upload_id)).toMatchObject({ status: 'paused', confirmed_count: 2, ready_to_fill: false });
    expect(claims.length).toBe(0);
  });

  it('服务确认失效的旧链接重新上传，仍有效的图位延用原地址', async () => {
    manifest.results[1].url = origin + '/img/expired';
    manifest.results[2].url = origin + '/img/valid-later';
    await save();
    const a = connect(async ({ items, onConfirmed }: any) => {
      expect(items.map((r: any) => r.slot)).toEqual([4]);
      onConfirmed(items[0].id, origin + '/img/replacement');
    }, async (url?: string) => url !== origin + '/img/expired');
    const job = await a.submit(manifestPath, randomUUID());
    await a.run(...claims.shift()!);
    expect(a.get(job.upload_id)).toMatchObject({ ready_to_fill: true, reused_count: 2, uploaded_count: 1 });
  });

  it('同大小的错图按缺图补传，网络中断保留原链接待核验', async () => {
    const input = await loadHandoff(manifestPath, origin);
    const changed = await fs.readFile(input.rows[0].local_path);
    changed[changed.length - 1] ^= 1;
    vi.stubGlobal('fetch', async () => new Response(new Uint8Array(changed), {
      headers: { 'content-type': 'image/jpeg', 'content-length': String(changed.length) }
    }));
    expect((await prepareRows(input.rows))[0].url).toBeNull();
    vi.stubGlobal('fetch', async () => { throw Error('断网'); });
    await expect(prepareRows(input.rows)).rejects.toMatchObject({ code: 'LINK_CHECK_NETWORK', retryable: true });
  });
});
