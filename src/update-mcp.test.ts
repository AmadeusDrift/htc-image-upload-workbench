import {afterAll, expect, it} from 'vitest';
import {once} from 'node:events';
import {spawn, type ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import * as fs from 'node:fs';
import * as path from 'node:path';
const require = createRequire(import.meta.url);
const guardModule = require.resolve('../electron/update-mcp.cjs');
const {bindMcpRuntime, createDesktopMcpGuard} = require(guardModule);
const version = '1.5.2';
const nativeExecutable = process.platform === 'win32' ? String(require('electron')) : process.execPath;
const workspaceTemp = path.resolve('work');
fs.mkdirSync(workspaceTemp, {recursive:true});
const base = fs.mkdtempSync(path.join(workspaceTemp, 'yuntu-mcp-update-'));
const children = new Set<ChildProcess>();
afterAll(async () => {
  const exits = [...children].filter(child => child.exitCode === null && child.signalCode === null).map(child => {
    const exit = once(child, 'exit');
    child.kill();
    return exit;
  });
  await Promise.all(exits);
  if (path.dirname(base) === workspaceTemp && path.basename(base).startsWith('yuntu-mcp-update-'))
    fs.rmSync(base, {recursive:true, force:true});
});

function childPeer(root:string, key = '', waitForParent = false) {
  const entry = path.join(path.dirname(nativeExecutable), 'resources', 'mcp', 'server.cjs');
  // Windows uses Electron's actual run-as-Node entry point. Other platforms
  // retain the interprocess test by substituting its packaged-runtime metadata.
  const script = `
    const [modulePath, stateRoot, key, wait, entryFile] = process.argv.slice(1);
    const {bindMcpRuntime}=require(modulePath);
    const runtime = process.versions.electron ? process :
      {platform:'win32', versions:{electron:'test'}, env:{ELECTRON_RUN_AS_NODE:'1'}, execPath:process.execPath};
    let guard, finish;
    function attach() {
      guard = bindMcpRuntime({entryFile,stateRoot,version:'1.5.2',workerKey:key,pollMs:30,onUpdate:()=>process.exit(0)},runtime);
      process.send('ready');
    }
    process.on('message', message => {
      if (message==='attach') attach();
      if (message==='hold') void guard.run(()=>new Promise(resolve=>{ finish=resolve; process.send('busy'); })).then(()=>process.send('idle'));
      if (message==='release') finish();
      if (message==='close') { guard?.close(); process.exit(0); }
    });
    if (wait==='true') process.send('waiting'); else attach();
  `;
  const child = spawn(nativeExecutable, ['-e', script, guardModule, root, key, String(waitForParent), entry],
    {env:{...process.env, ELECTRON_RUN_AS_NODE:'1'}, windowsHide:true, stdio:['ignore','ignore','inherit','ipc']});
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
}
async function command(child:ChildProcess, action:string, expected:string) {
  const event = once(child, 'message');
  child.send(action);
  expect((await event)[0]).toBe(expected);
}

it('refuses an active MCP call, drains the idle executable, fences reconnects, and allows work after a failed install', async () => {
  const stateRoot = path.join(base, randomUUID());
  const desktop = createDesktopMcpGuard({stateRoot, version, executable:nativeExecutable});
  try {
    const client = childPeer(stateRoot);
    expect((await once(client, 'message'))[0]).toBe('ready');
    await command(client, 'hold', 'busy');
    expect(desktop.busy()).toBe(true);
    expect(() => desktop.reserve()).toThrow(/正在处理/);
    await command(client, 'release', 'idle');
    expect(desktop.busy()).toBe(false);
    const exited = once(client, 'exit');
    desktop.reserve();
    const reconnect = childPeer(stateRoot);
    const declined = once(reconnect, 'exit');
    await desktop.waitForExit();
    expect((await exited)[0]).toBe(0);
    expect((await declined)[0]).toBe(0);
    desktop.handoff();
    desktop.release();
    const next = childPeer(stateRoot);
    expect((await once(next, 'message'))[0]).toBe('ready');
    const done = once(next, 'exit'); next.send('close'); await done;
  } finally { desktop.close(); }
});

it('covers the interval between detached spawn and worker bootstrap, then reclaims the actual process after a crash', async () => {
  const stateRoot = path.join(base, randomUUID());
  const desktop = createDesktopMcpGuard({stateRoot, version, executable:nativeExecutable});
  const entryFile = path.join(path.dirname(nativeExecutable), 'resources', 'mcp', 'server.cjs');
  const parent = bindMcpRuntime({version, entryFile, stateRoot, onUpdate() {}}, {
    platform:'win32', versions:{electron:'test'}, env:{ELECTRON_RUN_AS_NODE:'1'}, execPath:nativeExecutable,
  });
  try {
    const key = randomUUID();
    const child = parent.launchWorker(key, () => childPeer(stateRoot, key, true));
    expect(desktop.busy()).toBe(true);
    expect((await once(child, 'message'))[0]).toBe('waiting');
    expect(() => desktop.reserve()).toThrow(/正在处理/);
    await command(child, 'attach', 'ready');
    expect(() => desktop.reserve()).toThrow(/正在处理/);
    const gone = once(child, 'exit'); child.kill(); await gone;
    expect(desktop.busy()).toBe(false);
    desktop.reserve();
    expect(() => parent.launchWorker(randomUUID(), () => { throw Error('unexpected spawn'); })).toThrow(/安装云图更新/);
  } finally { desktop.release(); parent.close(); desktop.close(); }
});

it('isolates installations, preserves an installer handoff across desktop exit, and admits the newly installed version', () => {
  const stateRoot = path.join(base, randomUUID());
  const old = createDesktopMcpGuard({stateRoot, version, pid:2147483647, isAlive:() => false});
  old.reserve(); old.handoff(); old.close(true);
  const stillOld = createDesktopMcpGuard({stateRoot, version, isAlive:() => false});
  expect(() => stillOld.reserve()).toThrow(/安装云图更新/);
  stillOld.close();
  const executable = path.join(base, randomUUID() + '.exe');
  fs.writeFileSync(executable, '');
  const elsewhere = createDesktopMcpGuard({stateRoot, version, executable, isAlive:() => false});
  elsewhere.reserve(); elsewhere.close();
  const next = createDesktopMcpGuard({stateRoot, version:'1.5.3', isAlive:() => false});
  next.reserve(); next.close();
  const nodeOnly = bindMcpRuntime({version, entryFile:__filename, onUpdate() { throw Error('unexpected'); }});
  expect(nodeOnly.run(() => 'standalone')).toBe('standalone');
});
