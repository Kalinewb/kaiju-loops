// A secret file whose tool refuses an empty one is covered by a valid empty file of its kind (runner/stand-ins/).
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Access } from '../runner/adapters/types.ts';
import { bwrapArgv, createSandboxSpawner, sandboxStatus } from '../runner/sandbox.ts';
import type { SandboxOptions } from '../runner/sandbox.ts';
import { setup } from './helpers/server.ts';

const standIn = (file: string): string => fileURLToPath(new URL(`../runner/stand-ins/${file}`, import.meta.url));
const NAMES: [string, string][] = [
  ['.nuget/NuGet/NuGet.Config', 'NuGet.Config'],
  ['.m2/settings.xml', 'maven-settings.xml'],
  ['.composer/auth.json', 'empty.json'],
  ['.config/composer/auth.json', 'empty.json'],
  ['.docker/config.json', 'empty.json'],
  ['.terraform.d/credentials.tfrc.json', 'empty.json'],
];
const PLANTED = 'planted-fake-value';

const access: Access = { mode: 'read', writable: [], tools: [], network: false };
const scripted = { skip: process.platform === 'win32' && 'the stand-in for bwrap is a script run as a program, and links need rights there' };

async function folder(t: TestContext): Promise<string> {
  const path = await realpath(await mkdtemp(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'vibmngr-stand-ins-')));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function plant(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${PLANTED}\n`);
}

async function fakeHome(t: TestContext, names = NAMES.map(([name]) => name)): Promise<string> {
  const home = join(await folder(t), 'home');
  await mkdir(home);
  for (const name of names) await plant(join(home, name));
  return home;
}

function ended(child: ChildProcess): Promise<{ code: number | null; out: string; err: string }> {
  let out = '';
  let err = '';
  child.stdout?.on('data', (chunk) => { out += chunk; });
  child.stderr?.on('data', (chunk) => { err += chunk; });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

/** The arguments the Spawner passes to a program standing in for bwrap. */
async function argsFor(t: TestContext, options: SandboxOptions): Promise<string[]> {
  const bwrap = join(await folder(t), 'fake-bwrap');
  await writeFile(bwrap, `#!${process.execPath}\nconsole.log(JSON.stringify(process.argv.slice(2)));\n`);
  await chmod(bwrap, 0o755);
  const spawner = createSandboxSpawner(access, { uid: 1234, platform: 'linux', available: () => true, bwrap, ...options });
  const args = JSON.parse((await ended(spawner('tool', [], { cwd: '/', stdio: 'pipe' }))).out) as string[];
  return args.slice(0, args.indexOf('--'));
}

const has = (args: string[], words: string[]): boolean => args.some((_, i) => words.every((word, j) => args[i + j] === word));

test('each file whose tool refuses an empty one is covered by its stand-in, read-only', scripted, async (t) => {
  const home = await fakeHome(t);
  const args = await argsFor(t, { home });
  for (const [name, file] of NAMES) {
    const path = join(home, name);
    assert.ok(has(args, ['--ro-bind', standIn(file), path]), name);
    assert.equal(args.filter((word) => word === path).length, 1, `${name} has one mount`);
  }
  assert.ok(!args.join(' ').includes(PLANTED));
});

test('a linked file is covered at the place it leads to', scripted, async (t) => {
  const home = await fakeHome(t, []);
  const real = join(await folder(t), 'vault', 'docker.json');
  await plant(real);
  await mkdir(join(home, '.docker'));
  await symlink(real, join(home, '.docker/config.json'));
  const args = await argsFor(t, { home });
  assert.ok(has(args, ['--ro-bind', standIn('empty.json'), real]));
  assert.ok(!args.includes(join(home, '.docker/config.json')));
});

test('a name that does not exist adds no argument', scripted, async (t) => {
  const args = await argsFor(t, { home: await fakeHome(t, []), hidden: [] });
  assert.ok(!args.some((word) => NAMES.some(([name, file]) => word.endsWith(name) || word === standIn(file))));
});

test('one of the names that is a folder is emptied', scripted, async (t) => {
  const home = await fakeHome(t, []);
  await plant(join(home, '.m2/settings.xml', 'key'));
  const args = await argsFor(t, { home });
  assert.ok(has(args, ['--tmpfs', join(home, '.m2/settings.xml')]));
  assert.ok(!args.includes(standIn('maven-settings.xml')));
});

test('a stand-in that is not on the disk leaves the file covered with nothing', () => {
  const home = '/home/ada';
  const found = Object.fromEntries(NAMES.map(([name]) => [`${home}/${name}`, { at: `${home}/${name}`, folder: false }]));
  const args = bwrapArgv(access, { home, uid: 1234, found });
  for (const [name] of NAMES) assert.ok(has(args, ['--ro-bind', '/dev/null', `${home}/${name}`]), name);
});

/** Throws unless every tag is closed in order and there is one element at the top; returns that element's name. */
function root(xml: string): string {
  const body = xml.replace(/^<\?xml[^?]*\?>/, '').replace(/<!--[\s\S]*?-->/g, '').trim();
  const open: string[] = [];
  const tops: string[] = [];
  const rest = body.replace(/<(\/?)([A-Za-z][\w.-]*)((?:\s+[\w:.-]+="[^"<&]*")*)\s*(\/?)>/g, (_, closing, name, attributes, single) => {
    if (closing) {
      assert.ok(!attributes && !single);
      assert.equal(open.pop(), name, `</${name}> closes something else`);
    } else {
      if (!open.length) tops.push(name);
      if (!single) open.push(name);
    }
    return '';
  });
  assert.equal(rest.trim(), '', 'nothing but elements');
  assert.deepEqual(open, []);
  assert.equal(tops.length, 1);
  assert.ok(body.startsWith(`<${tops[0]}`));
  return tops[0]!;
}

test('the stand-ins are valid empty files, and NuGet keeps its one public source', () => {
  assert.deepEqual(JSON.parse(readFileSync(standIn('empty.json'), 'utf8')), {});
  const maven = readFileSync(standIn('maven-settings.xml'), 'utf8');
  assert.equal(root(maven), 'settings');
  assert.match(maven, /<settings\s*\/>/);
  const nuget = readFileSync(standIn('NuGet.Config'), 'utf8');
  assert.equal(root(nuget), 'configuration');
  assert.deepEqual([...nuget.matchAll(/<([A-Za-z]\w*)/g)].map((m) => m[1]), ['configuration', 'packageSources', 'add']);
  assert.match(nuget, /<add key="nuget\.org" value="https:\/\/api\.nuget\.org\/v3\/index\.json" protocolVersion="3" \/>/);
  assert.doesNotMatch(nuget, /password|apikey|credential|token|username/i);
});

test('the runner package holds all three stand-ins', async (t) => {
  const s = setup(); t.after(s.close);
  const res = await s.raw('/runner-package.tgz');
  assert.equal(res.status, 200);
  const file = join(await folder(t), 'package.tgz');
  await writeFile(file, Buffer.from(await res.arrayBuffer()));
  const paths = execFileSync('tar', ['-tzf', file], { encoding: 'utf8' }).split('\n');
  for (const name of new Set(NAMES.map(([, name]) => name))) assert.ok(paths.includes(`runner/stand-ins/${name}`), name);
});

test('a file the run was given by name is not covered', scripted, async (t) => {
  const home = await fakeHome(t);
  const given = join(home, '.docker/config.json');
  const args = await argsFor(t, { home, extraReadonly: [given] });
  assert.ok(has(args, ['--ro-bind', given, given]));
  assert.ok(!has(args, ['--ro-bind', standIn('empty.json'), given]));
  assert.ok(has(args, ['--ro-bind', standIn('empty.json'), join(home, '.composer/auth.json')]));
});

const here = sandboxStatus();

test('inside a real sandbox each file reads as its stand-in', { skip: !here.sandboxed && `bwrap cannot start a sandbox here: ${here.tech}` }, async (t) => {
  const home = await fakeHome(t);
  // The made-up home is under /tmp, which the sandbox replaces, so the folder holding it is given.
  const spawner = createSandboxSpawner(access, { home, extraReadonly: [dirname(home)] });
  const script = `console.log(JSON.stringify(process.argv.slice(1).map((path) => require('node:fs').readFileSync(path, 'utf8'))));`;
  const result = await ended(spawner(process.execPath, ['-e', script, ...NAMES.map(([name]) => join(home, name))], { stdio: 'pipe' }));
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(JSON.parse(result.out), NAMES.map(([, file]) => readFileSync(standIn(file), 'utf8')));
});
