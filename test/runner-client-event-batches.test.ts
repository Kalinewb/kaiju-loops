// The server takes at most MAX_EVENTS events in one call, and something in front of it may refuse a large body. A job's
// events, which carry its costs, are therefore sent in batches, in order.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { ApiError, RunnerClient } from '../runner/client.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { MAX_EVENTS, MAX_LOG_CHUNK } from '../shared/runner-api.ts';
import type { RunnerEvent } from '../shared/runner-api.ts';
import { tempDir } from './helpers/git.ts';
import { one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const event = (id: string, text = 'x'): RunnerEvent => ({ id, kind: 'progress', data: { text } });
const many = (n: number) => Array.from({ length: n }, (_, i) => event(`e${i}`));
const ids = (events: RunnerEvent[]) => events.map((e) => e.id);

function world(t: test.TestContext) {
  const dir = tempDir('vibmngr-batches-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  /** The bodies the server was asked to take, and those it took. */
  const asked: string[] = [];
  const took: string[] = [];
  const st: { answer: (call: number) => number } = { answer: () => 200 };
  const fetchFn: typeof fetch = async (_input, init) => {
    const body = String(init!.body);
    asked.push(body);
    const status = st.answer(asked.length);
    if (status === 200) took.push(body);
    return new Response(JSON.stringify(status === 200 ? { ok: true } : { error: `Words of call ${asked.length}.` }), { status });
  };
  const client = new RunnerClient({ baseUrl: 'http://server', token: 'test-token', spoolDir: dir, fetch: fetchFn });
  const batches = (bodies = took) => bodies.map((b) => (JSON.parse(b) as { events: RunnerEvent[] }).events);
  return { asked, took, st, client, batches };
}

test('1200 events arrive as 500, 500 and 200, in order', async (t) => {
  const w = world(t);
  assert.equal(MAX_EVENTS, 500);
  await w.client.events('j1', many(1200));
  assert.deepEqual(w.batches().map((b) => b.length), [500, 500, 200]);
  assert.deepEqual(ids(w.batches().flat()), ids(many(1200)));
});

test('an empty list sends nothing, and a small one is one request', async (t) => {
  const w = world(t);
  await w.client.events('j1', []);
  assert.equal(w.asked.length, 0);
  await w.client.events('j1', many(3));
  assert.equal(w.asked.length, 1);
});

test('a batch is at most MAX_LOG_CHUNK bytes of JSON, counted in bytes and not in characters', async (t) => {
  const w = world(t);
  // 450 000 bytes each, but only 150 000 characters.
  const events = [0, 1, 2, 3, 4].map((i) => event(`m${i}`, '€'.repeat(150_000)));
  await w.client.events('j1', events);
  assert.deepEqual(w.batches().map((b) => ids(b)), [['m0', 'm1'], ['m2', 'm3'], ['m4']]);
  for (const body of w.took) assert.ok(Buffer.byteLength(body) <= MAX_LOG_CHUNK);
});

test('a batch of exactly MAX_LOG_CHUNK bytes goes as one, and one byte more splits it', async (t) => {
  const w = world(t);
  const room = MAX_LOG_CHUNK - Buffer.byteLength(JSON.stringify({ events: [event('a', ''), event('b', '')] }));
  await w.client.events('j1', [event('a', 'x'.repeat(100)), event('b', 'x'.repeat(room - 100))]);
  assert.deepEqual(w.took.map((b) => Buffer.byteLength(b)), [MAX_LOG_CHUNK]);
  w.took.length = 0;
  await w.client.events('j1', [event('a', 'x'.repeat(100)), event('b', 'x'.repeat(room - 99))]);
  assert.deepEqual(w.batches().map((b) => ids(b)), [['a'], ['b']]);
});

test('an event larger than a batch goes alone', async (t) => {
  const w = world(t);
  await w.client.events('j1', [event('a'), event('big', 'x'.repeat(MAX_LOG_CHUNK + 1)), event('b'), event('c')]);
  assert.deepEqual(w.batches().map((b) => ids(b)), [['a'], ['big'], ['b', 'c']]);
});

test('a batch refused for good does not stop the others, and the first refusal is thrown at the end', async (t) => {
  const w = world(t);
  w.st.answer = (call) => (call === 2 ? 400 : 200);
  await assert.rejects(w.client.events('j1', many(1200)), (e: unknown) => e instanceof ApiError && e.status === 400);
  assert.equal(w.asked.length, 3);
  assert.deepEqual(ids(w.batches().flat()), [...ids(many(500)), ...ids(many(1200).slice(1000))]);
  assert.equal(w.client.pending(), 0);

  w.asked.length = 0;
  w.st.answer = () => 413;
  await assert.rejects(w.client.events('j1', many(1200)), (e: unknown) => e instanceof ApiError && e.message === 'Words of call 1.');
  assert.equal(w.asked.length, 3);
});

test('with the server away every batch is kept, and later sent in order', async (t) => {
  const w = world(t);
  w.st.answer = () => 503;
  await w.client.events('j1', many(1200));
  assert.equal(w.client.pending(), 3);
  w.st.answer = () => 200;
  assert.equal(await w.client.flush(), true);
  assert.deepEqual(w.batches().map((b) => b.length), [500, 500, 200]);
  assert.deepEqual(ids(w.batches().flat()), ids(many(1200)));
});

test('the real server takes all 1200 events', async (t) => {
  const s = setup();
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dir = tempDir('vibmngr-batches-');
  t.after(async () => {
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    rmSync(dir, { recursive: true, force: true }); s.close();
  });
  const joined = await RunnerClient.join(url, { code: createJoinCode(s.db).code, name: 'Test laptop' });
  seedProject(s.db, joined.machine_id, { repoUrl: 'file:///nowhere', body: 'Make built.txt.' });
  const client = new RunnerClient({ baseUrl: url, token: joined.token, spoolDir: dir });
  await client.hello({ version: 'test', os: 'linux', cores: 1, mem_mb: 1, providers: [{ kind: 'fake', ok: true, tech: '', plain: '', edits: true }], in_flight: [] });
  const { job } = await client.claim({ free_engineer_slots: 1, free_test_slots: 1 });
  assert.ok(job);
  // Check runs, because the server stores them: progress events only show that the machine is alive.
  const runs = Array.from({ length: 1200 }, (): RunnerEvent => ({
    id: crypto.randomUUID(), kind: 'check_run',
    data: { layer: 'own', cmd: 'true', tree_sha: 'abc', exit: 0, ok: true, cached: false, flaky: false, queued_ms: 0, duration_ms: 1 },
  }));
  await client.events(job.id, runs);
  assert.equal(client.pending(), 0);
  assert.equal(one<{ n: number }>(s.db, 'SELECT COUNT(*) AS n FROM check_runs WHERE job_id=?', job.id).n, 1200);
});
