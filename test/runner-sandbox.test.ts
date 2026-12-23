import test from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Access } from '../runner/adapters/types.ts';
import { SandboxError, bwrapArgv, createSandboxSpawner, passThroughSpawner, sandboxStatus } from '../runner/sandbox.ts';
import type { SandboxMachine } from '../runner/sandbox.ts';

const MACHINE: SandboxMachine = { home: '/home/ada', uid: 1234, hidden: [] };
const access = (over: Partial<Access> = {}): Access => ({ mode: 'write', writable: ['/srv/work/b', '/srv/work/a'], tools: ['edit', 'shell'], network: false, ...over });

const BEFORE = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/run/user'];
const AFTER = [
  '--unshare-pid', '--die-with-parent', '--new-session',
  '--setenv', 'TMPDIR', '/tmp',
  '--setenv', 'XDG_STATE_HOME', '/tmp/state',
  '--setenv', 'XDG_CACHE_HOME', '/tmp/cache',
  '--setenv', 'XDG_CONFIG_HOME', '/tmp/config',
];
const TWO = ['--bind', '/srv/work/a', '/srv/work/a', '--bind', '/srv/work/b', '/srv/work/b'];

test('the arguments for a run that changes two folders, without network', () => {
  assert.deepEqual(bwrapArgv(access(), MACHINE), [...BEFORE, ...TWO, ...AFTER, '--unshare-net']);
});

test('the arguments for a reading run: nothing is writable, even if folders are named', () => {
  assert.deepEqual(bwrapArgv(access({ mode: 'read' }), MACHINE), [...BEFORE, ...AFTER, '--unshare-net']);
});

test('the arguments with network', () => {
  assert.deepEqual(bwrapArgv(access({ network: true }), MACHINE), [...BEFORE, ...TWO, ...AFTER]);
});

test('extra folders are bound in both modes, inner folders after outer ones, read-only winning', () => {
  const machine = { ...MACHINE, extraWritable: ['/home/ada/.provider/', '/srv/shared'], extraReadonly: ['/srv/work/a/hooks', '/srv/shared'] };
  assert.deepEqual(bwrapArgv(access({ writable: ['/srv/work/a'] }), machine), [
    ...BEFORE,
    '--bind', '/home/ada/.provider', '/home/ada/.provider',
    '--ro-bind', '/srv/shared', '/srv/shared',
    '--bind', '/srv/work/a', '/srv/work/a',
    '--ro-bind', '/srv/work/a/hooks', '/srv/work/a/hooks',
    ...AFTER, '--unshare-net',
  ]);
  const reading = bwrapArgv(access({ mode: 'read' }), { ...MACHINE, extraWritable: ['/home/ada/.provider'] });
  assert.deepEqual(reading, [...BEFORE, '--bind', '/home/ada/.provider', '/home/ada/.provider', ...AFTER, '--unshare-net']);
});

test('the order folders and keys are given in does not change the result', () => {
  const turned: Access = { network: false, tools: ['shell', 'edit'], writable: ['/srv/work/a', '/srv/work/b'], mode: 'write' };
  assert.deepEqual(bwrapArgv(turned, { hidden: [], uid: 1234, home: '/home/ada' }), bwrapArgv(access(), MACHINE));
});

test('hidden folders are emptied before any folder is bound', () => {
  const args = bwrapArgv(access(), { ...MACHINE, hidden: ['/run/dbus'] });
  assert.deepEqual(args, [...BEFORE, '--tmpfs', '/run/dbus', ...TWO, ...AFTER, '--unshare-net']);
});

function refused(run: () => unknown, tech: RegExp): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof SandboxError);
    assert.equal(error.code, 'sandbox_folder_refused');
    assert.match(error.tech, tech);
    assert.ok(error.message.includes(error.tech) && error.message.includes(error.plain), 'the message has both wordings');
    assert.doesNotMatch(error.plain, /\/|bwrap|sandbox/i);
    return true;
  });
}

test('the whole system, the home folder, the shared temporary and runtime folders and relative paths are refused', () => {
  for (const [path, why] of [
    ['/', /whole system/], ['//', /whole system/], ['/srv/..', /whole system/],
    ['/home/ada', /home folder/], ['/home/ada/', /home folder/], ['/home/ada/x/..', /home folder/], ['/home', /home folder/],
    ['/run', /runtime folder/], ['/run/user/1234', /runtime folder/],
    ['/tmp', /temporary folder/], ['/tmp/', /temporary folder/],
    ['work', /not an absolute path/], ['./work', /not an absolute path/], ['', /not an absolute path/],
  ] as const) {
    refused(() => bwrapArgv(access({ writable: [path] }), MACHINE), why);
    refused(() => bwrapArgv(access({ mode: 'read' }), { ...MACHINE, extraWritable: [path] }), why);
  }
  refused(() => bwrapArgv(access(), { ...MACHINE, extraReadonly: ['/'] }), /whole system/);
  refused(() => bwrapArgv(access(), { ...MACHINE, extraReadonly: ['notes'] }), /not an absolute path/);
  refused(() => createSandboxSpawner(access({ writable: ['/home/ada'] }), { ...MACHINE, platform: 'linux', available: () => true }), /home folder/);
  assert.doesNotThrow(() => bwrapArgv(access({ writable: ['/home/ada/project', '/home/adam'] }), MACHINE));
});

interface Ended { code: number | null; out: string; err: string }
function ended(child: ChildProcess): Promise<Ended> {
  let out = '';
  let err = '';
  child.stdout?.on('data', (chunk) => { out += chunk; });
  child.stderr?.on('data', (chunk) => { err += chunk; });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

async function folder(t: import('node:test').TestContext): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'vibmngr-sandbox-')));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('a link that leads to the home folder is refused like the home folder', { skip: process.platform === 'win32' && 'making links needs rights there' }, async (t) => {
  const base = await folder(t);
  const home = join(base, 'home');
  await mkdir(join(home, 'project'), { recursive: true });
  await symlink(home, join(base, 'link'));
  const options = { home, uid: 1234, hidden: [], platform: 'linux' as const, available: () => true };
  refused(() => createSandboxSpawner(access({ writable: [join(base, 'link')] }), options), /home folder/);
  refused(() => createSandboxSpawner(access({ mode: 'read' }), { ...options, extraWritable: [join(base, 'link')] }), /home folder/);
  assert.doesNotThrow(() => createSandboxSpawner(access({ writable: [join(base, 'link', 'project'), join(base, 'not-made-yet')] }), options));
});

const MISSING = { platform: 'linux', available: () => false } as const;

test('without bwrap a run that changes files is refused on Linux, with both wordings', () => {
  assert.throws(() => createSandboxSpawner(access(), MISSING), (error: unknown) => {
    assert.ok(error instanceof SandboxError);
    assert.equal(error.code, 'sandbox_missing');
    assert.match(error.tech, /bwrap/);
    assert.ok(error.message.includes(error.tech) && error.message.includes(error.plain));
    assert.doesNotMatch(error.plain, /\/|bwrap|bubblewrap|sandbox/i);
    return true;
  });
});

test('without bwrap, reading runs, other systems and allowed runs start the process directly', () => {
  assert.equal(createSandboxSpawner(access({ mode: 'read' }), MISSING), passThroughSpawner);
  assert.equal(createSandboxSpawner(access(), { ...MISSING, allowUnsandboxed: true }), passThroughSpawner);
  for (const platform of ['darwin', 'win32'] as const) {
    assert.equal(createSandboxSpawner(access(), { platform, available: () => true }), passThroughSpawner);
    assert.equal(sandboxStatus({ platform, available: () => true }).sandboxed, false);
  }
});

test('the pass-through keeps the folder, environment and output of the caller', async (t) => {
  const cwd = await folder(t);
  const child = passThroughSpawner(process.execPath, ['-e', 'console.log(process.cwd(), process.env.MARK)'], { cwd, env: { MARK: 'kept' }, stdio: 'pipe' });
  assert.equal((await ended(child)).out, `${cwd} kept\n`);
});

test('the status says whether the AI is kept in, in both wordings', () => {
  const off = sandboxStatus(MISSING);
  assert.equal(off.sandboxed, false);
  assert.equal(off.code, 'sandbox_off');
  assert.match(off.tech, /bwrap/);
  assert.equal(off.plain, 'This machine cannot keep the AI inside the project folder, so nothing is built or tested here, and a review that needs the internet is refused. Ask whoever looks after the machine to set that up.');
  assert.match(sandboxStatus({ platform: 'darwin' }).tech, /darwin/);
  const on = sandboxStatus({ platform: 'linux', available: () => true });
  assert.equal(on.sandboxed, true);
  assert.equal(on.code, 'sandbox_on');
  assert.ok(on.tech.length > 0);
  for (const { plain } of [on, off]) assert.doesNotMatch(plain, /\/|bwrap|bubblewrap|sandbox/i);
});

test('a bwrap program that cannot start counts as missing, and the technical wording says why', () => {
  const status = sandboxStatus({ platform: 'linux', bwrap: '/no/such/bwrap' });
  assert.equal(status.sandboxed, false);
  assert.match(status.tech, /ENOENT/);
});

/** A stand-in for bwrap that reports how it was started, so this runs on machines that cannot make a sandbox. */
async function standIn(t: import('node:test').TestContext): Promise<string> {
  const path = join(await folder(t), 'stand-in');
  await writeFile(path, `#!${process.execPath}\nconsole.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), mark: process.env.MARK }));\n`);
  await chmod(path, 0o755);
  return path;
}

const scripted = { skip: process.platform === 'win32' && 'the stand-in is a script run as a program' };

test('a bwrap that is installed but not allowed to make a sandbox counts as missing', scripted, async (t) => {
  // It answers --version like the real one and refuses only the sandbox itself, so a version check would pass it.
  const bwrap = join(await folder(t), 'refused');
  await writeFile(bwrap, `#!${process.execPath}
if (process.argv.includes('--unshare-net')) { console.error('bwrap: No permissions to create a new namespace'); process.exit(1); }
console.log('bubblewrap 0.0.0');
`);
  await chmod(bwrap, 0o755);
  const check = { platform: 'linux', bwrap } as const;
  const status = sandboxStatus(check);
  assert.equal(status.sandboxed, false);
  assert.equal(status.code, 'sandbox_off');
  assert.match(status.tech, /No permissions to create a new namespace/);
  assert.equal(status.plain, sandboxStatus(MISSING).plain);
  assert.throws(() => createSandboxSpawner(access(), check), { name: 'SandboxError', code: 'sandbox_missing', tech: /No permissions/ });
  assert.equal(createSandboxSpawner(access({ mode: 'read' }), check), passThroughSpawner);
});

test('this machine\'s message bus is hidden where there is one', scripted, async (t) => {
  const bwrap = await standIn(t);
  const spawner = createSandboxSpawner(access({ mode: 'read' }), { platform: 'linux', available: () => true, bwrap });
  const args = JSON.parse((await ended(spawner('tool', [], { cwd: '/', stdio: 'pipe' }))).out).args as string[];
  assert.equal(args.join(' ').includes('--tmpfs /run/dbus'), existsSync('/run/dbus'));
});

test('the spawner runs bwrap with the arguments, then the command, keeping the caller options', scripted, async (t) => {
  const bwrap = await standIn(t);
  const spawner = createSandboxSpawner(access(), { ...MACHINE, platform: 'linux', available: () => true, bwrap });
  const options: SpawnOptions = { cwd: '/', env: { MARK: 'kept' }, stdio: 'pipe', shell: true };
  const seen = JSON.parse((await ended(spawner('tool', ['--flag', 'two words; $(x)'], options))).out);
  assert.deepEqual(seen.args, [...bwrapArgv(access(), MACHINE), '--', 'tool', '--flag', 'two words; $(x)']);
  assert.equal(seen.cwd, '/');
  assert.equal(seen.mark, 'kept');
});

test('a working folder under /tmp stays visible, read-only unless the run may write there', { skip: process.platform !== 'linux' && 'about the Linux sandbox' }, async (t) => {
  const bwrap = await standIn(t);
  const inside = await realpath(await mkdtemp('/tmp/vibmngr-cwd-'));
  t.after(() => rm(inside, { recursive: true, force: true }));
  const options = { ...MACHINE, platform: 'linux', available: () => true, bwrap } as const;
  const start = async (given: Access, where: string) => JSON.parse((await ended(createSandboxSpawner(given, options)('tool', [], { cwd: where, stdio: 'pipe' }))).out).args as string[];

  assert.deepEqual(await start(access({ mode: 'read' }), inside), [...bwrapArgv(access({ mode: 'read' }), { ...MACHINE, extraReadonly: [inside] }), '--', 'tool']);
  assert.deepEqual(await start(access({ writable: [inside] }), inside), [...bwrapArgv(access({ writable: [inside] }), MACHINE), '--', 'tool']);
  // /tmp itself is never put back: that would undo the private /tmp.
  assert.deepEqual(await start(access(), '/tmp'), [...bwrapArgv(access(), MACHINE), '--', 'tool']);
});

// ---------- with a real sandbox ----------

const here = sandboxStatus();
const real = { skip: !here.sandboxed && `bwrap cannot start a sandbox here: ${here.tech}` };
const repository = fileURLToPath(new URL('..', import.meta.url));

function node(spawner: ReturnType<typeof createSandboxSpawner>, script: string, args: string[], options: SpawnOptions = {}): ChildProcess {
  return spawner(process.execPath, ['-e', script, ...args], { stdio: 'pipe', ...options });
}

test('inside the sandbox a given folder can be written and the repository cannot', real, async (t) => {
  const work = await folder(t);
  const outside = join(repository, `.sandbox-probe-${process.pid}`);
  t.after(() => rm(outside, { force: true }));
  const spawner = createSandboxSpawner(access({ writable: [work] }));
  const script = `
    const fs = require('node:fs');
    const [inside, outside] = process.argv.slice(1);
    fs.writeFileSync(inside, 'yes');
    try { fs.writeFileSync(outside, 'no'); console.log('written'); } catch (e) { console.log(e.code); }`;
  const result = await ended(node(spawner, script, [join(work, 'made'), outside], { cwd: work }));
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /^(EROFS|ENOENT)\n$/); // ENOENT when the repository itself sits under /tmp
  assert.equal(await readFile(join(work, 'made'), 'utf8'), 'yes');
  assert.equal(existsSync(outside), false);
});

test('a reading run cannot write, also in its own working folder', real, async (t) => {
  const work = await folder(t);
  await mkdir(join(work, 'sub'));
  const script = `try { require('node:fs').writeFileSync('made', 'x'); console.log('written'); } catch (e) { console.log(e.code); }`;
  const result = await ended(node(createSandboxSpawner(access({ mode: 'read' })), script, [], { cwd: join(work, 'sub') }));
  assert.equal(result.out, 'EROFS\n', result.err);
});

test('there is no network unless the run may use it', real, async (t) => {
  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = String((server.address() as AddressInfo).port);
  const script = `
    const socket = require('node:net').connect(Number(process.argv[1]), '127.0.0.1');
    socket.on('connect', () => { console.log('connected'); socket.destroy(); });
    socket.on('error', () => console.log('no network'));`;
  const connect = async (network: boolean) => (await ended(node(createSandboxSpawner(access({ mode: 'read', network })), script, [port]))).out;
  assert.equal(await connect(false), 'no network\n');
  assert.equal(await connect(true), 'connected\n');
});

test('stopping the run stops everything it started', real, async (t) => {
  const work = await folder(t);
  const beats = [join(work, 'command'), join(work, 'child')];
  // The command starts a detached child of its own; both keep adding to a file.
  const beat = `setInterval(() => require('node:fs').appendFileSync(process.argv[1], '.'), 20);`;
  const script = `
    require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(beat)}, process.argv[2]], { detached: true, stdio: 'ignore' }).unref();
    ${beat}`;
  const controller = new AbortController();
  const child = node(createSandboxSpawner(access({ writable: [work] })), script, beats, { signal: controller.signal, stdio: 'ignore' });
  const done = new Promise<void>((resolve) => { child.on('error', () => {}); child.on('close', () => resolve()); });
  t.after(() => controller.abort());
  for (let i = 0; i < 500 && !beats.every((path) => existsSync(path)); i++) await sleep(20);
  assert.ok(beats.every((path) => existsSync(path)), 'both processes are running');

  controller.abort();
  await done;
  await sleep(200);
  const sizes = () => Promise.all(beats.map(async (path) => (await stat(path)).size));
  const before = await sizes();
  await sleep(300);
  assert.deepEqual(await sizes(), before);
});
