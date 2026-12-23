// A full disk must not cost a job any of its log: a piece that cannot be added to the job's kept file waits in memory, in
// order, and is sent later. A real server, and its real log files; adding to a kept file fails as on a full disk.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, readFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { RunnerClient } from '../runner/client.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { RoleResult } from '../runner/adapters/types.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { MAX_LOG_CHUNK } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const NOTE = words('log_part_refused').plain;

/** Adding to a file the test names fails with ENOSPC. Returns what lets it work again. */
function fullDisk(t: test.TestContext, full: (path: string) => boolean) {
  const real = fs.appendFileSync;
  const mock = t.mock.method(fs, 'appendFileSync', ((path: any, data: any, options?: any) => {
    if (full(String(path))) throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
    real(path, data, options);
  }) as typeof fs.appendFileSync);
  syncBuiltinESMExports();
  return () => { mock.mock.restore(); syncBuiltinESMExports(); };
}

async function listen(t: test.TestContext) {
  const s = setup();
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    t.mock.restoreAll(); syncBuiltinESMExports();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    s.close();
  });
  const logOf = (job: string) => {
    const file = join(s.dir, 'logs', job, 'job.log');
    return existsSync(file) ? readFileSync(file, 'utf8') : '';
  };
  return { s, url, logOf };
}

async function world(t: test.TestContext) {
  const { s, url, logOf } = await listen(t);
  const dir = tempDir('vibmngr-log-disk-full-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const said = t.mock.method(console, 'error', () => {});
  const joined = await RunnerClient.join(url, { code: createJoinCode(s.db).code, name: 'Test laptop' });
  seedProject(s.db, joined.machine_id, { repoUrl: 'file:///nowhere', body: 'Make built.txt.' });
  const st = { away: false, failing: false, gate: null as Promise<void> | null };
  const fetchFn: typeof fetch = async (input, init) => {
    if (st.gate) await st.gate;
    if (st.away) return new Response('', { status: 503 });
    if (st.failing) return new Response('{}', { status: 500 });
    return fetch(input, init);
  };
  const start = () => new RunnerClient({ baseUrl: url, token: joined.token, spoolDir: dir, fetch: fetchFn });
  const client = start();
  await client.hello({ version: 'test', os: 'linux', cores: 1, mem_mb: 1, providers: [{ kind: 'fake', ok: true, tech: '', plain: '', edits: true }], in_flight: [] });
  const claimed = await client.claim({ free_engineer_slots: 1, free_test_slots: 1 });
  assert.ok(claimed.job);
  const job = claimed.job.id;
  const file = join(dir, `${job}.jsonl`);
  const stateFile = join(dir, 'state.json');

  /** Sends the job's log text piece by piece, each where the last one ended, and checks that all of it was taken. */
  let offset = 0;
  const write = async (...pieces: string[]) => {
    for (const piece of pieces) {
      const taken = await client.log(job, offset, piece);
      assert.equal(taken, Buffer.byteLength(piece));
      offset += taken;
    }
  };
  const full = () => fullDisk(t, (path) => path === file);
  const lines = () => said.mock.calls.map((c) => c.arguments.join(' '));
  return { s, st, client, start, job, log: () => logOf(job), file, stateFile, write, full, lines };
}

test('with the server away and no kept file yet, pieces that cannot be written are taken and all arrive', async (t) => {
  const w = await world(t);
  w.full();
  w.st.away = true;
  await w.write('one\n', 'two ü\n', 'three\n');
  assert.equal(w.client.pending(), 3);
  assert.equal(existsSync(w.file), false);
  w.st.away = false;
  assert.equal(await w.client.flush(), true);
  assert.equal(w.log(), 'one\ntwo ü\nthree\n');
  assert.equal(w.client.pending(), 0);
  assert.equal(existsSync(w.stateFile), false);
  assert.deepEqual(w.lines(), [`Could not add to ${w.file} (ENOSPC). The job's log text waits in memory.`], 'the file and the code once, never the text');
});

test('the lines of the job file go first, then the pieces that came while the disk was full', async (t) => {
  const w = await world(t);
  w.st.away = true;
  await w.write('one\n', 'two\n');
  const room = w.full();
  await w.write('three\n', 'four\n');
  assert.equal(w.client.pending(), 4);
  w.st.away = false;
  assert.equal(await w.client.flush(), true);
  assert.equal(w.log(), 'one\ntwo\nthree\nfour\n');
  room();
  assert.equal(w.lines().filter((line) => line.startsWith('Could not add to')).length, 1, w.lines().join('\n'));
  assert.deepEqual(w.lines().filter((line) => /three|four/.test(line)), []);
});

test('pieces the server fails on for a while wait in memory and all arrive', async (t) => {
  const w = await world(t);
  w.full();
  w.st.failing = true;
  await w.write('one\n', 'two\n');
  assert.equal(await w.client.flush(), false);
  const state = JSON.parse(readFileSync(w.stateFile, 'utf8')) as { failing: Record<string, number> };
  assert.equal(Object.keys(state.failing).length, 1, "the failed piece's 24 hours have started");
  w.st.failing = false;
  assert.equal(await w.client.flush(), true);
  assert.equal(w.log(), 'one\ntwo\n');
  assert.equal(existsSync(w.stateFile), false);
});

test('held pieces go into the file when the disk has room again, and a restart sends them all', async (t) => {
  const w = await world(t);
  const room = w.full();
  w.st.away = true;
  await w.write('one\n', 'two\n');
  room();
  assert.equal(await w.client.flush(), false);
  assert.equal(readFileSync(w.file, 'utf8').split('\n').filter(Boolean).length, 2);
  w.st.away = false;
  assert.equal(await w.start().flush(), true);
  assert.equal(w.log(), 'one\ntwo\n');
  assert.equal(existsSync(w.stateFile), false);
});

test('a piece that comes after a held one does not overtake it, also when the file could take it', async (t) => {
  const w = await world(t);
  const room = w.full();
  w.st.away = true;
  await w.write('one\n');
  // A flush that is still asking the server when the disk gets room again, so it has not moved the held piece.
  let open!: () => void;
  w.st.gate = new Promise<void>((done) => { open = done; });
  const flushing = w.client.flush();
  room();
  const next = w.write('two\n');
  open();
  await Promise.all([flushing, next]);
  assert.equal(existsSync(w.file), false, 'the new piece did not go into the file ahead of the held one');
  w.st.gate = null;
  w.st.away = false;
  assert.equal(await w.client.flush(), true);
  assert.equal(w.log(), 'one\ntwo\n');
});

test('events and a finish that can be neither sent nor kept are still thrown', async (t) => {
  const w = await world(t);
  w.full();
  w.st.away = true;
  await w.write('one\n');
  await assert.rejects(w.client.events(w.job, [{ id: 'e1', kind: 'progress', data: { text: 'half done' } }]), { code: 'ENOSPC' });
  await assert.rejects(w.client.finish(w.job, { error: 'The computer could not run it.' }), { code: 'ENOSPC' });
  assert.equal(w.client.pending(), 1);
});

test('a runner with a full disk, while the server is away for a moment, ends its job with a whole log', async (t) => {
  // This computer's secrets would make the log hider hold back text that looks like the start of one.
  const saved = Object.entries(process.env).filter(([name]) => /^(ANTHROPIC|CLAUDE)_|^(https?|all)_proxy$/i.test(name));
  for (const [name] of saved) delete process.env[name];
  t.after(() => { Object.assign(process.env, Object.fromEntries(saved)); });
  const text = `${'a'.repeat(MAX_LOG_CHUNK)}${'b'.repeat(MAX_LOG_CHUNK)}end\n`;
  const adapter = { ...fakeAdapter, async run(run: { log(t: string): void }): Promise<RoleResult> {
    run.log(text);
    return { state: 'error', text: 'done', usage: { tokensIn: 1, tokensOut: 1, costEstimated: false }, limitsSeen: [], durationMs: 1 };
  } } as typeof fakeAdapter;
  const { s, url, logOf } = await listen(t);
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  t.after(() => { remote.close(); rmSync(home, { recursive: true, force: true }); });
  let refused = 0;
  const net: typeof fetch = async (input, init) => {
    if (new URL(String(input)).pathname.endsWith('/log') && refused < 2) { refused++; return new Response('', { status: 503 }); }
    return fetch(input, init);
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: adapter.kind, name: 'Test laptop', pollMs: 20, fetch: net,
    adapters: registryOf([adapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  seedProject(s.db, one<{ id: string }>(s.db, 'SELECT id FROM machines').id, { repoUrl: remote.remote, body: 'Make built.txt.' });
  const runner = new Runner(config);
  t.after(() => runner.stop());
  t.mock.method(console, 'error', () => {});
  fullDisk(t, (path) => path.startsWith(home) && path.endsWith('.jsonl'));
  assert.equal(await runner.runOnce(), true);
  assert.equal(refused, 2);
  const job = one<{ id: string; state: string }>(s.db, 'SELECT id, state FROM jobs');
  assert.notEqual(job.state, 'leased', 'the job finished');
  const log = logOf(job.id);
  assert.ok(!log.includes(NOTE), 'nothing says that text was lost');
  // The job's own first lines come before the agent's text.
  assert.ok(log.endsWith(`\n${text}`), 'the agent text, whole and in order, at the end');
  assert.equal(log.length - log.indexOf('a'.repeat(100)), text.length, 'every piece once');
});
