// A finished job is reported even when its events are refused or cannot be kept, a finish that cannot be kept never ends
// the runner, and a kept report is flushed to disk.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { readFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { createJoinCode } from '../server/engine/machines.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { RunnerClient } from '../runner/client.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { RunnerEvent } from '../shared/runner-api.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { addTask, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

interface Call { op: string; job: string; body: string }

/** A real server and a runner with the fake provider, with a fetch in between that can refuse a report of a job. */
async function world(t: test.TestContext) {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  /** The reports of jobs the runner tried to send, in order. */
  const calls: Call[] = [];
  const net: { answer: (c: Call) => number | null } = { answer: () => null };
  const between: typeof fetch = async (input, init) => {
    const found = /\/jobs\/([^/]+)\/(log|events|finish)$/.exec(new URL(String(input)).pathname);
    if (found) {
      const call = { job: found[1]!, op: found[2]!, body: String(init!.body) };
      calls.push(call);
      const status = net.answer(call);
      if (status !== null) return new Response(JSON.stringify({ error: 'Words from the server.' }), { status });
    }
    return fetch(input, init);
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: fakeAdapter.kind, name: 'Test laptop', pollMs: 20, fetch: between,
    adapters: registryOf([fakeAdapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  seedProject(s.db, one<{ id: string }>(s.db, 'SELECT id FROM machines').id, { repoUrl: remote.remote, body: 'Make built.txt.', files: ['built.txt'] });
  const runner = new Runner(config);
  const said = t.mock.method(console, 'error', () => {});
  const lines = () => said.mock.calls.map((c) => c.arguments.join(' '));

  /** Nothing can be added to a kept file: the runner's disk is full. The server writes as before. Returns what makes room. */
  const fillDisk = () => {
    const real = fs.appendFileSync;
    const mock = t.mock.method(fs, 'appendFileSync', (...args: Parameters<typeof fs.appendFileSync>) => {
      if (String(args[0]).startsWith(home)) throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
      real(...args);
    });
    syncBuiltinESMExports();
    return () => { mock.mock.restore(); syncBuiltinESMExports(); };
  };
  t.after(async () => {
    t.mock.restoreAll(); syncBuiltinESMExports();
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  });

  const job = (id: string) => one<{ state: string; result: string | null }>(s.db, 'SELECT state, result FROM jobs WHERE id=?', id);
  const stage = (id: string) => one<{ stage: string }>(s.db, 'SELECT stage FROM tasks WHERE id=?', id).stage;
  const ops = () => calls.map((c) => c.op);
  return { db: s.db, runner, net, calls, ops, lines, job, stage, fillDisk };
}

for (const status of [400, 413]) {
  test(`events refused with ${status}: the finish still arrives, and one line says so without their text`, async (t) => {
    const w = await world(t);
    w.net.answer = (c) => (c.op === 'events' ? status : null);
    assert.equal(await w.runner.runOnce(), true);

    const sent = w.calls.find((c) => c.op === 'events')!;
    const id = sent.job;
    assert.equal(w.job(id).state, 'done', 'the job is no longer leased');
    assert.notEqual(w.stage('N-1'), 'ready');
    assert.notEqual(w.stage('N-1'), 'building');
    assert.deepEqual(w.lines(), [`reporting the events of job ${id}: Words from the server.`]);
    const events = (JSON.parse(sent.body) as { events: RunnerEvent[] }).events;
    assert.ok(events.length);
    for (const e of events) for (const text of [e.id, e.kind, JSON.stringify(e.data)]) assert.ok(!w.lines()[0]!.includes(text));
  });
}

test('events that can be neither sent nor kept do not hold back the finish', async (t) => {
  const w = await world(t);
  w.net.answer = (c) => (c.op === 'events' ? 503 : null);
  w.fillDisk();
  assert.equal(await w.runner.runOnce(), true);

  const finish = w.calls.find((c) => c.op === 'finish')!;
  assert.equal(w.job(finish.job).state, 'done');
  assert.deepEqual(w.lines(), [`reporting the events of job ${finish.job}: ENOSPC`]);
});

test('a finish that can be neither sent nor kept does not end the runner, which takes and finishes the next job', async (t) => {
  const w = await world(t);
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => { unhandled.push(e); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => { process.off('unhandledRejection', onUnhandled); });

  w.net.answer = (c) => (c.op === 'finish' ? 503 : null);
  const room = w.fillDisk();
  const first = (await w.runner.claimOne())!;
  await assert.doesNotReject(first.done);
  const lost = w.calls.find((c) => c.op === 'finish')!.job;
  assert.equal(w.job(lost).state, 'leased', 'the lease runs out as for a lost machine');
  assert.deepEqual(w.lines(), [`reporting job ${lost}: ENOSPC`]);

  room();
  w.net.answer = () => null;
  addTask(w.db, 'N-2', 2, { files: ['other.txt'] });
  w.db.prepare('UPDATE machines SET engineer_slots=2').run(); // the lost job holds its slot until its lease runs out
  assert.equal(await w.runner.runOnce(), true);
  const next = w.calls.filter((c) => c.op === 'finish').at(-1)!.job;
  assert.notEqual(next, lost);
  assert.equal(w.job(next).state, 'done');
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(unhandled, []);
});

for (const eventsRefused of [false, true]) {
  test(`a result refused with 400 is followed by the error result${eventsRefused ? ', also when the events were refused' : ''}`, async (t) => {
    const w = await world(t);
    w.net.answer = (c) => (c.op === 'events' && eventsRefused) || (c.op === 'finish' && 'result' in JSON.parse(c.body)) ? 400 : null;
    assert.equal(await w.runner.runOnce(), true);

    const finishes = w.calls.filter((c) => c.op === 'finish');
    assert.equal(finishes.length, 2);
    assert.deepEqual(JSON.parse(finishes[1]!.body), { error: "The server refused this runner's result: Words from the server." });
    assert.equal(w.job(finishes[1]!.job).state, 'failed');
  });
}

test('an error result that can be neither sent nor kept is said too, and nothing is thrown', async (t) => {
  const w = await world(t);
  w.net.answer = (c) => (c.op !== 'finish' ? null : 'result' in JSON.parse(c.body) ? 400 : 503);
  w.fillDisk();
  assert.equal(await w.runner.runOnce(), true);

  const id = w.calls.find((c) => c.op === 'finish')!.job;
  assert.deepEqual(w.lines(), [`reporting job ${id}: Words from the server.`, `reporting job ${id}: ENOSPC`]);
});

test('a kept line is flushed to disk, and is whole in the file when the call returns', async (t) => {
  const home = tempDir('vibmngr-keep-flush-');
  const real = fs.appendFileSync;
  const appended = t.mock.method(fs, 'appendFileSync', (...args: Parameters<typeof fs.appendFileSync>) => { real(...args); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); rmSync(home, { recursive: true, force: true }); });
  const client = new RunnerClient({ baseUrl: 'http://server', token: 't', spoolDir: join(home, 'spool'), fetch: async () => new Response('{}', { status: 503 }) });

  const body = { result: { outcome: 'passed' as const } };
  await client.finish('a', body);
  assert.equal(appended.mock.callCount(), 1);
  assert.deepEqual(appended.mock.calls[0]!.arguments[2], { flush: true });
  assert.equal(readFileSync(join(home, 'spool', 'a.jsonl'), 'utf8'), `${JSON.stringify({ op: 'finish', job: 'a', body })}\n`);
});

test('with nothing failing the log goes first, then the events, then the finish, and nothing is printed', async (t) => {
  const w = await world(t);
  assert.equal(await w.runner.runOnce(), true);
  assert.deepEqual(w.ops(), ['log', 'events', 'finish']);
  assert.equal(w.job(w.calls[0]!.job).state, 'done');
  assert.deepEqual(w.lines(), []);
});
