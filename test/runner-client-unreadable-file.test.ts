// One kept file that cannot be read (no rights, a failing disk, a folder in its place) fails for that file only: the
// other reports are still sent, counted and named, the machine can still say hello, and the file is left as it is.
// A folder in the file's place is used where it can be, because file rights do not stop root.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { RunnerClient } from '../runner/client.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { RunnerEvent } from '../shared/runner-api.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const HOUR = 60 * 60 * 1000;
const TOKEN = 'vmr_secret-token-value-0123456789';
const passed = { result: { outcome: 'passed' as const } };
const event = (id: string): RunnerEvent => ({ id, kind: 'progress', data: { text: `private text of ${id}` } });

function world(t: test.TestContext) {
  const home = tempDir('vibmngr-unreadable-');
  const dir = join(home, 'spool');
  mkdirSync(dir);
  /** What the server took, in order: the op, the job and, for events, their ids, for a log its offset. */
  const taken: string[] = [];
  const st: { time: number; answer: (op: string, job: string) => number | null; onTake: () => void } = { time: 1_000_000_000, answer: () => null, onTake: () => {} };
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const [, job, op] = /\/jobs\/([^/]+)\/(\w+)$/.exec(url.pathname)!;
    const status = st.answer(op!, job!);
    if (status !== null) return new Response(JSON.stringify({ error: 'Words from the server.' }), { status });
    const what = op === 'events' ? ` ${(JSON.parse(String(init!.body)) as { events: RunnerEvent[] }).events.map((e) => e.id).join(',')}`
      : op === 'log' ? ` ${url.searchParams.get('offset')}` : '';
    taken.push(`${op} ${job}${what}`);
    st.onTake();
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const start = () => new RunnerClient({ baseUrl: 'http://server', token: TOKEN, spoolDir: dir, fetch: fetchFn, now: () => st.time });
  const said = t.mock.method(console, 'error', () => {});
  const lines = () => said.mock.calls.map((c) => c.arguments.join(' '));
  const file = (job: string) => join(dir, `${job}.jsonl`);
  const stateFile = join(dir, 'state.json');
  const state = () => JSON.parse(readFileSync(stateFile, 'utf8')) as { failing: Record<string, number>; lost: Record<string, unknown> };

  /** A folder where the job's kept file would be. */
  const block = (job: string) => mkdirSync(file(job));
  const unblock = (job: string) => rmSync(file(job), { recursive: true });
  /** Reading the job's file fails as on a failing disk. Returns what lets it work again. */
  const failRead = (job: string, code = 'EIO') => {
    const real = fs.readFileSync;
    const mock = t.mock.method(fs, 'readFileSync', ((path: fs.PathOrFileDescriptor, options?: any) => {
      if (path === file(job)) throw Object.assign(new Error(`${code}: cannot read`), { code });
      return real(path, options);
    }) as typeof fs.readFileSync);
    syncBuiltinESMExports();
    return () => { mock.mock.restore(); syncBuiltinESMExports(); };
  };
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); rmSync(home, { recursive: true, force: true }); });

  /** Keeps reports while the server is away. */
  const away = async (report: () => Promise<unknown>) => {
    const before = st.answer;
    st.answer = () => 503;
    await report();
    st.answer = before;
  };
  return { st, taken, start, lines, file, stateFile, state, block, unblock, failRead, away };
}

test('a live finish and live events of another job are sent, although one kept file cannot be read', async (t) => {
  const w = world(t);
  w.block('j1');
  const client = w.start();
  await client.events('j2', [event('a')]);
  await client.finish('j2', passed);
  assert.deepEqual(w.taken, ['events j2 a', 'finish j2']);
  assert.equal(client.pending(), 0);
});

test('the other kept files are flushed, counted and named, and the flush does not say everything was sent', async (t) => {
  const w = world(t);
  w.block('j1');
  const client = w.start();
  await w.away(async () => { await client.events('j2', [event('a')]); await client.finish('j3', passed); });
  assert.equal(client.pending(), 2);
  assert.deepEqual(client.unfinished(), ['j3']);
  assert.equal(await client.flush(), false);
  assert.deepEqual(w.taken.sort(), ['events j2 a', 'finish j3']);
  assert.equal(client.pending(), 0);
  assert.deepEqual(client.unfinished(), []);
  assert.equal(await client.flush(), false, 'the skipped file is still there');
});

test('a live report of the unreadable file\'s own job is sent, and thrown only when it can be neither sent nor kept', async (t) => {
  const w = world(t);
  w.block('j1');
  const client = w.start();
  await client.events('j1', [event('a')]);
  await client.finish('j1', passed);
  assert.deepEqual(w.taken, ['events j1 a', 'finish j1']);

  w.st.answer = () => 503;
  await assert.rejects(client.events('j1', [event('b')]), (e: NodeJS.ErrnoException) => e.code === 'EISDIR');
});

test('a live report of the job whose file cannot be read is kept behind it when the server cannot take it', async (t) => {
  const w = world(t);
  const client = w.start();
  await w.away(() => client.events('j1', [event('a')]));
  const restore = w.failRead('j1');
  await w.away(() => client.events('j1', [event('b')]));
  restore();
  assert.equal(client.pending(), 2);
  assert.equal(await client.flush(), true);
  assert.deepEqual(w.taken, ['events j1 a', 'events j1 b']);
});

test('one line names the file and the code, once over several flushes, and again only after it was readable in between', async (t) => {
  const w = world(t);
  const client = w.start();
  await w.away(() => client.events('j1', [event('a')]));
  const before = readFileSync(w.file('j1'), 'utf8');
  const restore = w.failRead('j1', 'EACCES');
  for (let i = 0; i < 3; i++) assert.equal(await client.flush(), false);
  client.pending(); client.unfinished();
  await client.events('j2', [event('b')]);
  assert.equal(w.lines().length, 1);
  const line = w.lines()[0]!;
  assert.ok(line.includes(w.file('j1')), line);
  assert.match(line, /\bEACCES\b/);
  assert.doesNotMatch(line, /private text|cannot read/);
  assert.ok(!line.includes(TOKEN));
  restore();
  assert.equal(readFileSync(w.file('j1'), 'utf8'), before, 'the file was not changed');

  w.st.answer = (_, job) => (job === 'j1' ? 500 : null);
  assert.equal(await client.flush(), false); // readable: the server fails on the report
  const again = w.failRead('j1', 'EACCES');
  await client.flush(); await client.flush();
  assert.equal(w.lines().length, 2);
  again();
});

test('the stored failing times stay while a file cannot be read, and count once it can', async (t) => {
  const w = world(t);
  w.st.answer = () => 500;
  await w.start().finish('j1', passed);
  await w.start().finish('j2', passed);
  const kept = w.state().failing;
  assert.equal(Object.keys(kept).length, 2);

  renameSync(w.file('j1'), `${w.file('j1')}.aside`);
  w.block('j1');
  w.st.time += 2 * HOUR;
  const client = w.start(); // a restart
  assert.deepEqual(client.unfinished(), [], 'j2 has been failing for two hours');
  assert.deepEqual(w.state().failing, kept);
  assert.equal(await client.flush(), false);
  assert.deepEqual(w.state().failing, kept);

  w.unblock('j1');
  renameSync(`${w.file('j1')}.aside`, w.file('j1'));
  assert.equal(client.pending(), 2);
  assert.deepEqual(client.unfinished(), [], 'the time of j1 was not started again');
});

test('after the folder is replaced by a real kept file, its reports are sent in order', async (t) => {
  const w = world(t);
  const client = w.start();
  await w.away(async () => { await client.events('j1', [event('a')]); await client.events('j1', [event('b')]); await client.finish('j1', passed); });
  renameSync(w.file('j1'), `${w.file('j1')}.aside`);
  w.block('j1');
  assert.equal(await client.flush(), false);
  assert.equal(client.pending(), 0);
  w.unblock('j1');
  renameSync(`${w.file('j1')}.aside`, w.file('j1'));
  assert.deepEqual(client.unfinished(), ['j1']);
  assert.equal(await client.flush(), true);
  assert.deepEqual(w.taken, ['events j1 a', 'events j1 b', 'finish j1']);
  assert.equal(existsSync(w.file('j1')), false);
});

for (const [what, target] of [['a link to itself', (file: string) => file], ['a link to nothing', (file: string) => `${file}.gone/nothing`]] as const) {
  test(`${what} in the spool fails for itself only, and is left there`, async (t) => {
    const w = world(t);
    symlinkSync(target(w.file('j1')), w.file('j1'));
    const client = w.start();
    await w.away(() => client.finish('j2', passed));
    assert.deepEqual(client.unfinished(), ['j2']);
    assert.equal(await client.flush(), false);
    assert.deepEqual(w.taken, ['finish j2']);
    assert.ok(lstatSync(w.file('j1')).isSymbolicLink());
    assert.equal(w.lines().length, 1);
  });
}

test('when the file cannot be read again after sending, what was sent is not sent again', async (t) => {
  const w = world(t);
  const client = w.start();
  await w.away(async () => { await client.events('j1', [event('a')]); await client.events('j1', [event('b')]); });
  let restore = () => {};
  w.st.onTake = () => { if (w.taken.length === 2) restore = w.failRead('j1'); };
  assert.equal(await client.flush(), true);
  assert.equal(await client.flush(), false);
  restore();
  w.st.onTake = () => {};
  assert.equal(client.pending(), 0);
  assert.equal(await client.flush(), true);
  assert.deepEqual(w.taken, ['events j1 a', 'events j1 b']);
  assert.equal(existsSync(w.file('j1')), false);
});

test('a live finish of the job with the unreadable file keeps the shift of its log for the lines still in that file', async (t) => {
  const w = world(t);
  writeFileSync(w.stateFile, JSON.stringify({ failing: {}, lost: { j1: { noteAt: 0, shift: 7 } } }));
  w.block('j1');
  const client = w.start();
  await client.finish('j1', passed);
  assert.ok(w.state().lost.j1);
  w.unblock('j1');
  writeFileSync(w.file('j1'), `${JSON.stringify({ op: 'log', job: 'j1', offset: 0, text: 'x' })}\n`);
  assert.equal(await client.flush(), true);
  assert.deepEqual(w.taken, ['finish j1', 'log j1 7']);
  assert.equal(existsSync(w.stateFile), false);
});

test('with the real runner a hello, a heartbeat and a claim still work, and the job is reported', async (t) => {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const calls: string[] = [];
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: fakeAdapter.kind, name: 'Test laptop', pollMs: 20,
    fetch: async (input, init) => { calls.push(new URL(String(input)).pathname.replace('/api/runner/', '')); return fetch(input, init); },
    adapters: registryOf([fakeAdapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  seedProject(s.db, one<{ id: string }>(s.db, 'SELECT id FROM machines').id, { repoUrl: remote.remote, body: 'Make built.txt.', files: ['built.txt'] });
  mkdirSync(join(home, 'spool', 'other-job.jsonl'), { recursive: true });
  const said = t.mock.method(console, 'error', () => {});
  const runner = new Runner(config);
  t.after(async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  });

  const active = await runner.claimOne(); // says hello first
  assert.ok(active);
  await runner.beat();
  await active.done;
  assert.equal(calls.filter((c) => c === 'hello').length, 1);
  assert.equal(calls.filter((c) => c === 'heartbeat').length, 1);
  assert.equal(calls.filter((c) => c === 'claim').length, 1);
  assert.equal(calls.filter((c) => c.endsWith('/finish')).length, 1);
  assert.equal(one<{ state: string }>(s.db, 'SELECT state FROM jobs').state, 'done');
  const lines = said.mock.calls.map((c) => c.arguments.join(' '));
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0]!, /other-job\.jsonl.*EISDIR/);
});
