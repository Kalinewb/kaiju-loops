import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Access } from '../runner/adapters/types.ts';
import { SandboxError, bwrapArgv, createSandboxSpawner, sandboxStatus } from '../runner/sandbox.ts';
import type { SandboxOptions } from '../runner/sandbox.ts';

const FOLDERS = [
  '.ssh', '.aws', '.gnupg', '.azure', '.config/gcloud', '.config/gh', '.kube', '.claude', '.codex', '.gemini',
  '.config/pip', '.config/glab-cli', '.config/op', '.password-store', '.local/share/keyrings',
];
const FILES = [
  '.netrc', '.git-credentials', '.config/git/credentials', '.npmrc', '.docker/config.json', '.claude.json',
  '.cargo/credentials', '.cargo/credentials.toml', '.pypirc', '.yarnrc', '.yarnrc.yml', '.gem/credentials',
  '.composer/auth.json', '.config/composer/auth.json', '.m2/settings.xml', '.gradle/gradle.properties',
  '.nuget/NuGet/NuGet.Config', '.terraform.d/credentials.tfrc.json', '.vault-token', '.config/hub', '.pgpass', '.my.cnf',
];
const PLANTED = 'planted-fake-value';
/** The files covered by a valid empty file of their kind, not by /dev/null. */
const standIn = (file: string): string => fileURLToPath(new URL(`../runner/stand-ins/${file}`, import.meta.url));
const STAND_INS: Record<string, string> = {
  '.nuget/NuGet/NuGet.Config': standIn('NuGet.Config'), '.m2/settings.xml': standIn('maven-settings.xml'),
  '.composer/auth.json': standIn('empty.json'), '.config/composer/auth.json': standIn('empty.json'),
  '.docker/config.json': standIn('empty.json'), '.terraform.d/credentials.tfrc.json': standIn('empty.json'),
};

const access = (over: Partial<Access> = {}): Access => ({ mode: 'read', writable: [], tools: [], network: false, ...over });
const scripted = { skip: process.platform === 'win32' && 'the stand-in is a script run as a program, and links need rights there' };

/** A folder of its own under the temporary folder, with no links in its path. */
async function folder(t: TestContext): Promise<string> {
  // /tmp where there is one: it is what the sandbox makes private, and short enough for a socket's path.
  const path = await realpath(await mkdtemp(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'vibmngr-secrets-')));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function plant(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${PLANTED}\n`);
}

/** A fake home holding the named folders (each with a planted key) and files. */
async function fakeHome(t: TestContext, folders = FOLDERS, files = FILES): Promise<string> {
  const home = join(await folder(t), 'home');
  await mkdir(home);
  for (const name of folders) await plant(join(home, name, 'key'));
  for (const name of files) await plant(join(home, name));
  return home;
}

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

/** The arguments the Spawner really passes, taken from a stand-in for bwrap, so no sandbox is needed. */
async function argsFor(t: TestContext, given: Access, options: SandboxOptions): Promise<string[]> {
  const bwrap = join(await folder(t), 'stand-in');
  await writeFile(bwrap, `#!${process.execPath}\nconsole.log(JSON.stringify(process.argv.slice(2)));\n`);
  await chmod(bwrap, 0o755);
  const spawner = createSandboxSpawner(given, { uid: 1234, platform: 'linux', available: () => true, bwrap, ...options });
  const args = JSON.parse((await ended(spawner('tool', [], { cwd: '/', stdio: 'pipe' }))).out) as string[];
  return args.slice(0, args.indexOf('--'));
}

/** Where in the arguments this run of words starts, or -1. */
const position = (args: string[], words: string[]): number => args.findIndex((_, i) => words.every((word, j) => args[i + j] === word));
const emptied = (path: string): string[] => ['--tmpfs', path];
const blanked = (path: string): string[] => ['--ro-bind', '/dev/null', path];
const has = (args: string[], words: string[]): boolean => position(args, words) >= 0;
const mentions = (args: string[], path: string): boolean => args.includes(path);

test('every secret folder is emptied and every secret file is blanked', scripted, async (t) => {
  const home = await fakeHome(t);
  const args = await argsFor(t, access(), { home });
  for (const name of FOLDERS) assert.ok(has(args, emptied(join(home, name))), name);
  for (const name of FILES) {
    const standIn = STAND_INS[name];
    assert.ok(has(args, standIn ? ['--ro-bind', standIn, join(home, name)] : blanked(join(home, name))), name);
  }
  assert.ok(!args.join(' ').includes(PLANTED));
});

test('secrets that are not there are skipped', scripted, async (t) => {
  const home = await fakeHome(t, ['.ssh'], ['.netrc']);
  const args = await argsFor(t, access(), { home });
  assert.ok(has(args, emptied(join(home, '.ssh'))));
  assert.ok(has(args, blanked(join(home, '.netrc'))));
  for (const name of [...FOLDERS, ...FILES].filter((name) => name !== '.ssh' && name !== '.netrc')) assert.ok(!mentions(args, join(home, name)), name);
});

test('the arguments are decided from the facts given, without looking at the disk', () => {
  const found = {
    '/home/ada/.ssh': { at: '/home/ada/.ssh', folder: true },
    '/home/ada/.netrc': { at: '/home/ada/.netrc', folder: false },
  };
  const args = bwrapArgv(access(), { home: '/home/ada', uid: 1234, found });
  assert.ok(has(args, [...blanked('/home/ada/.netrc'), ...emptied('/home/ada/.ssh')]));
  assert.ok(!mentions(args, '/home/ada/.aws'));
});

test('a sign-in folder or file the run was given is not hidden, and the other secrets still are', scripted, async (t) => {
  const home = await fakeHome(t);
  const login = join(home, '.claude');
  const file = join(home, '.claude.json');
  const args = await argsFor(t, access(), { home, extraWritable: [login], extraReadonly: [file] });
  assert.ok(has(args, ['--bind', login, login]));
  assert.ok(has(args, ['--ro-bind', file, file]));
  assert.ok(!has(args, emptied(login)));
  assert.ok(!has(args, blanked(file)));
  assert.ok(has(args, emptied(join(home, '.ssh'))));
  assert.ok(has(args, emptied(join(home, '.codex'))));
});

test('a secret inside a folder the run was given is hidden after that folder is bound', scripted, async (t) => {
  const home = await fakeHome(t);
  const config = join(home, '.config');
  for (const [given, options, flag] of [
    [access(), { extraWritable: [config] }, '--bind'],
    [access(), { extraReadonly: [config] }, '--ro-bind'],
    [access({ mode: 'write', writable: [config] }), {}, '--bind'],
  ] as [Access, SandboxOptions, string][]) {
    const args = await argsFor(t, given, { home, ...options });
    const bound = position(args, [flag, config, config]);
    assert.ok(bound >= 0);
    for (const hide of [emptied(join(config, 'gcloud')), emptied(join(config, 'gh')), blanked(join(config, 'git/credentials'))]) {
      assert.ok(position(args, hide) > bound, hide.join(' '));
    }
  }
});

test('a folder given from inside a hidden one is put back after the hide', scripted, async (t) => {
  const home = await fakeHome(t);
  const inner = join(home, '.claude', 'projects');
  await mkdir(inner);
  const args = await argsFor(t, access(), { home, extraWritable: [inner] });
  const hidden = position(args, emptied(join(home, '.claude')));
  assert.ok(hidden >= 0);
  assert.ok(position(args, ['--bind', inner, inner]) > hidden);
});

test('a folder that is only the run\'s own writable folder does not uncover a secret of the same name', scripted, async (t) => {
  const home = await fakeHome(t);
  const ssh = join(home, '.ssh');
  const args = await argsFor(t, access({ mode: 'write', writable: [ssh] }), { home });
  assert.ok(position(args, emptied(ssh)) > position(args, ['--bind', ssh, ssh]));
});

test('a linked secret is hidden where it leads', scripted, async (t) => {
  const home = await fakeHome(t, [], []);
  const vault = join(await folder(t), 'vault');
  await plant(join(vault, 'ssh', 'key'));
  await plant(join(vault, 'netrc'));
  await symlink(join(vault, 'ssh'), join(home, '.ssh'));
  await symlink(join(vault, 'netrc'), join(home, '.netrc'));
  await symlink('/dev/null', join(home, '.npmrc'));
  await symlink(join(vault, 'gone'), join(home, '.aws'));
  const args = await argsFor(t, access(), { home });
  assert.ok(has(args, emptied(join(vault, 'ssh'))));
  assert.ok(has(args, blanked(join(vault, 'netrc'))));
  for (const path of [join(home, '.ssh'), join(home, '.netrc'), join(home, '.aws'), join(vault, 'gone')]) assert.ok(!mentions(args, path), path);
  assert.ok(!has(args, blanked('/dev/null')), 'the null device is left alone');

  const given = await argsFor(t, access(), { home, extraWritable: [join(home, '.ssh')] });
  assert.ok(!has(given, emptied(join(vault, 'ssh'))), 'a given sign-in folder that is a link is not hidden either');
});

test('a linked folder the run was given cannot uncover a secret inside where it leads', scripted, async (t) => {
  const home = await fakeHome(t, [], []);
  const base = await folder(t);
  const real = join(base, 'a-config');
  await plant(join(real, 'gh', 'key'));
  await symlink(real, join(home, '.config'));
  const link = join(home, '.config');
  const args = await argsFor(t, access(), { home, extraReadonly: [link] });
  const bound = position(args, ['--ro-bind', link, link]);
  assert.ok(bound >= 0);
  assert.ok(position(args, emptied(join(real, 'gh'))) > bound);
});

test('more secrets can be named, and a name that is not a full path is refused', scripted, async (t) => {
  const home = await fakeHome(t, [], []);
  const token = join(home, 'runner', 'token');
  await plant(token);
  const args = await argsFor(t, access(), { home, extraSecrets: [token, join(home, 'not-there')] });
  assert.ok(has(args, blanked(token)));
  assert.ok(!mentions(args, join(home, 'not-there')));
  assert.throws(() => createSandboxSpawner(access(), { home, extraSecrets: ['token'], platform: 'linux', available: () => true }), (error: unknown) => {
    assert.ok(error instanceof SandboxError);
    assert.match(error.tech, /not an absolute path/);
    assert.doesNotMatch(error.plain, /\/|bwrap|sandbox/i);
    return true;
  });
});

test('a socket is blanked, a socket folder is emptied, and two names for one place count once', scripted, async (t) => {
  const base = await folder(t);
  const run = join(base, 'run');
  await mkdir(join(run, 'containerd'), { recursive: true });
  await plant(join(run, 'docker.sock'));
  await symlink(run, join(base, 'var-run'));
  const hidden = [run, join(base, 'var-run')].flatMap((path) => [join(path, 'docker.sock'), join(path, 'containerd')]);
  const args = await argsFor(t, access(), { home: join(base, 'home'), hidden });
  assert.ok(has(args, blanked(join(run, 'docker.sock'))));
  assert.ok(has(args, emptied(join(run, 'containerd'))));
  assert.equal(args.filter((word) => word === join(run, 'docker.sock')).length, 1);
  assert.equal(args.filter((word) => word === join(run, 'containerd')).length, 1);
  assert.ok(!args.some((word) => word.startsWith(join(base, 'var-run'))));
});

test('this machine\'s container sockets are hidden where there are any', scripted, async (t) => {
  const home = await fakeHome(t, [], []);
  const args = await argsFor(t, access(), { home });
  for (const path of ['/run/docker.sock', '/run/containerd', '/run/podman']) {
    if (existsSync(path)) assert.ok(mentions(args, realpathSync(path)), path);
    else assert.ok(!mentions(args, path), path);
  }
});

// ---------- with a real sandbox ----------

const here = sandboxStatus();
const real = { skip: !here.sandboxed && `bwrap cannot start a sandbox here: ${here.tech}` };

test('inside the sandbox a planted key cannot be read and a hidden socket does not answer', real, async (t) => {
  const home = await fakeHome(t);
  const base = dirname(home);
  const open = join(home, 'notes');
  await plant(open);
  const sockets = [join(home, '.ssh', 'agent.sock'), join(home, 'control.sock'), join(base, 'open.sock')];
  for (const path of sockets) {
    const server = createServer((socket) => socket.end());
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(path, resolve));
    t.after(() => server.close());
  }
  // The fake home sits under /tmp, so the folder holding it is given: what is not a secret can then be seen inside.
  const spawner = createSandboxSpawner(access(), { home, extraReadonly: [base], extraSecrets: [sockets[1]!] });
  const script = `
    const fs = require('node:fs');
    const net = require('node:net');
    const [planted, ...paths] = JSON.parse(process.argv[1]);
    const read = (path) => { try { return fs.readFileSync(path, 'utf8').includes(planted); } catch { return false; } };
    const connect = (path) => new Promise((resolve) => {
      const socket = net.connect(path);
      socket.on('connect', () => { socket.destroy(); resolve(true); });
      socket.on('error', () => resolve(false));
    });
    const files = paths.slice(0, -3).map(read);
    Promise.all(paths.slice(-3).map(connect)).then((answers) => console.log(JSON.stringify({ files, answers })));`;
  const secrets = [...FOLDERS.map((name) => join(home, name, 'key')), ...FILES.map((name) => join(home, name))];
  const result = await ended(spawner(process.execPath, ['-e', script, JSON.stringify([PLANTED, open, ...secrets, ...sockets])], { stdio: 'pipe' }));
  assert.equal(result.code, 0, result.err);
  // The first file and the last socket are not secrets: they show that the probe can read and connect at all.
  assert.deepEqual(JSON.parse(result.out), { files: [true, ...secrets.map(() => false)], answers: [false, false, true] });
});
