// A computer whose runner is older than this server says so (GET /api/machines, `outdated`). The server and the runner
// each work out a mark of their own copy of the code (runner/code-mark.ts) and the two are compared.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { codeMark } from '../runner/code-mark.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { RUNNER_VERSION, Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { addSampleProjects } from '../server/engine/sample-projects.ts';
import { runnerPackageRoute, servedCodeMark } from '../server/routes/runner-package.ts';
import { joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const ROOT = resolve(import.meta.dirname, '..');

const put = (root: string, rel: string, text: string) => {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};

function tree(t: test.TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'vibmngr-mark-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  put(root, 'package.json', '{"type":"module"}\n');
  put(root, 'runner/index.ts', 'export const a = 1;\n');
  put(root, 'runner/adapters/fake.ts', 'export const b = 2;\n');
  put(root, 'shared/words.ts', 'export const c = 3;\n');
  return root;
}

test('the mark is the same for a tree, its unpacked package and a copy, whatever the file times and left-out files', async (t) => {
  const root = tree(t);
  const mark = codeMark(root)!;
  assert.match(mark, /^[0-9a-f]{12}$/);

  const app = new Hono();
  runnerPackageRoute(app as any, undefined, { root });
  const unpacked = mkdtempSync(join(tmpdir(), 'vibmngr-mark-unpacked-'));
  const packed = mkdtempSync(join(tmpdir(), 'vibmngr-mark-packed-'));
  t.after(() => { rmSync(unpacked, { recursive: true, force: true }); rmSync(packed, { recursive: true, force: true }); });
  const res = await app.request('/runner-package.tgz');
  assert.equal(res.status, 200);
  writeFileSync(join(packed, 'pkg.tgz'), Buffer.from(await res.arrayBuffer()));
  execFileSync('tar', ['-xzf', join(packed, 'pkg.tgz'), '-C', unpacked]);
  assert.equal(codeMark(unpacked), mark, 'unpacked package');

  // As the installer copies with --source.
  const copy = mkdtempSync(join(tmpdir(), 'vibmngr-mark-copy-'));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  for (const entry of ['runner', 'shared', 'package.json']) cpSync(join(root, entry), join(copy, entry), { recursive: true });
  assert.equal(codeMark(copy), mark, 'copied folder');

  for (const f of ['package.json', 'runner/index.ts', 'shared/words.ts']) utimesSync(join(root, f), 1000, 1000);
  assert.equal(codeMark(root), mark, 'other file times');

  for (const f of ['.env', 'runner/.env', 'runner/vibmngr.db', 'runner/node_modules/dep/index.js', 'shared/test/a.ts', 'README.md']) put(root, f, 'left out');
  symlinkSync('/etc/hostname', join(root, 'runner/a-link'));
  assert.equal(codeMark(root), mark, 'left-out files and links');
});

test('the mark changes with one byte, a renamed file and an added file, and is null without the runner', (t) => {
  const root = tree(t);
  const seen = new Set([codeMark(root)]);
  const differs = (what: string) => { const mark = codeMark(root); assert.ok(mark && !seen.has(mark), what); seen.add(mark); };
  put(root, 'shared/words.ts', 'export const c = 4;\n');
  differs('one changed byte');
  renameSync(join(root, 'shared/words.ts'), join(root, 'shared/word.ts'));
  differs('a renamed file');
  put(root, 'runner/new.ts', '');
  differs('an added file');
  rmSync(join(root, 'runner/index.ts'));
  assert.equal(codeMark(root), null);
});

test('the server keeps its mark until a file changes, and has none when there is no runner', async (t) => {
  const root = tree(t);
  const served = servedCodeMark(root);
  assert.equal(await served(), codeMark(root));
  put(root, 'runner/index.ts', 'export const a = 100;\n');
  assert.equal(await served(), codeMark(root), 'a changed file gives a new mark');
  rmSync(join(root, 'runner'), { recursive: true });
  assert.equal(await served(), null);
  assert.equal(await servedCodeMark(join(root, 'nowhere'))(), null);
});

const listed = async (s: ReturnType<typeof setup>) => {
  await s.login();
  const r = await s.call('GET', '/api/machines');
  assert.equal(r.status, 200);
  return r.json.machines as { id: string; name: string; outdated?: { code: string; tech: string; plain: string } }[];
};

test('a real runner from this checkout that joins and says hello is not outdated', async (t) => {
  const s = setup();
  const home = mkdtempSync(join(tmpdir(), 'vibmngr-mark-home-'));
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const config: RunnerConfig = { ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), name: 'Laptop', adapters: registryOf([fakeAdapter]) };
  let runner: Runner | undefined;
  t.after(async () => {
    await runner?.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    rmSync(home, { recursive: true, force: true }); s.close();
  });
  const stored = () => one<{ version: string }>(s.db, 'SELECT version FROM machines').version;
  const expected = `${RUNNER_VERSION}+${codeMark(ROOT)}`;

  await joinServer(config, createJoinCode(s.db).code);
  assert.equal(stored(), expected, 'join sends the mark');
  s.db.prepare("UPDATE machines SET version='0.1.0'").run();
  runner = new Runner(config);
  await runner.connect();
  assert.equal(stored(), expected, 'hello sends the mark');

  const [m] = await listed(s);
  assert.equal(m.name, 'Laptop');
  assert.equal(m.outdated, undefined);
});

test('another mark or none is outdated, in both wordings; no version and sample computers are not', async (t) => {
  const s = setup(); t.after(s.close);
  const versions = { Old: '0.1.0', Other: '0.1.0+000000000000', Silent: null, Live: '0.1.0' };
  const ids: Record<string, string> = {};
  for (const [name, version] of Object.entries(versions)) {
    ids[name] = joinMachine(s.db, name).machine_id;
    s.db.prepare('UPDATE machines SET version=? WHERE id=?').run(version, ids[name]);
  }
  // The two kinds of sample computer: an id that starts with "sample-", and one that only the sample marker names.
  const { marker } = addSampleProjects(s.db, Date.now());
  s.db.prepare("UPDATE machines SET version='0.1.0' WHERE id LIKE 'sample-%'").run();
  const key = one<{ key: string }>(s.db, "SELECT key FROM settings WHERE value LIKE '%sample-machine%'").key;
  s.db.prepare('UPDATE settings SET value=? WHERE key=?').run(JSON.stringify({ ...marker, machines: [...marker.machines, ids.Live] }), key);

  const list = await listed(s);
  const by = Object.fromEntries(list.map((m) => [m.name, m]));
  for (const name of ['Old', 'Other']) {
    const said = by[name].outdated!;
    assert.equal(said.code, 'machine_outdated', name);
    assert.equal(said.plain, 'This computer runs an older version of VibMngr. Newer fixes, safety fixes too, are missing there.');
    assert.ok(said.tech.includes(versions[name as 'Old']) && said.tech.includes(codeMark(ROOT)!), said.tech);
  }
  assert.equal(by.Silent.outdated, undefined, 'no stored version');
  assert.equal(by.Live.outdated, undefined, 'named by the sample marker');
  assert.equal(by['Sample machine'].outdated, undefined, 'sample id');

  const text = JSON.stringify(list);
  for (const folder of [ROOT, s.dir, homedir(), tmpdir() + '/']) assert.ok(!text.includes(folder), `the answer holds ${folder}`);
});

test('a hello with a new version tells open pages once; the same hello again tells them nothing', async (t) => {
  const s = setup(); t.after(s.close);
  const code = createJoinCode(s.db).code;
  const joined = await s.read(await s.raw('/api/runner/join', { method: 'POST', body: { code, name: 'Laptop', version: '0.1.0' } }));
  assert.equal(joined.status, 201);
  const hello = async (version: string) => {
    const r = await s.withToken(joined.json.token, 'POST', '/api/runner/hello', { version, os: 'linux', cores: 1, mem_mb: 1, providers: [], in_flight: [] });
    assert.equal(r.status, 200);
  };
  await hello('0.1.0'); // the first hello brings the computer to ready
  const heard: unknown[] = [];
  s.hub.subscribe((e) => heard.push(e.message));
  const version = `0.1.0+${codeMark(ROOT)}`;
  await hello(version);
  assert.deepEqual(heard, [{ topic: 'machines' }]);
  await hello(version);
  assert.deepEqual(heard, [{ topic: 'machines' }]);
});
