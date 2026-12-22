// A job that has ended but whose result still waits to be sent is still this runner's: it stays in the heartbeats and in
// hello, so its lease does not run out and the work is not done twice. The server is real (over HTTP); a fetch in front of
// it answers the finish report badly. Time passes by moving the stored lease times back, or on the runner's own clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expireLeases } from '../server/engine/leases.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { RunnerClient } from '../runner/client.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { all, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const tail = (url: string) => new URL(url).pathname.replace('/api/runner/', '');

async function world(adapter: ProviderAdapter = fakeAdapter) {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  /** `status` is what the server answered; undefined when the fetch in front answered for it. */
  const calls: { path: string; body: any; status?: number }[] = [];
  const net = { finishFails: true, runnerClockAhead: 0 };
  const fetchFn: typeof fetch = async (input, init) => {
    const path = tail(String(input));
    let body: any; try { body = init?.body && typeof init.body === 'string' ? JSON.parse(init.body) : undefined; } catch { /* a text body */ }
    const call: (typeof calls)[number] = { path, body };
    calls.push(call);
    if (net.finishFails && path.endsWith('/finish')) return json(500, { error: 'The server broke.' });
    const res = await fetch(input, init);
    call.status = res.status;
    return res;
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: adapter.kind, name: 'Test laptop', pollMs: 20, fetch: fetchFn,
    adapters: registryOf([adapter]), sandbox: { available: () => false, allowUnsandboxed: true }, now: () => Date.now() + net.runnerClockAhead,
  };
  await joinServer(config, createJoinCode(s.db).code);
  seedProject(s.db, one<{ id: string }>(s.db, 'SELECT id FROM machines').id, { repoUrl: remote.remote, body: 'Make built.txt.' });
  const runner = new Runner(config);
  const runners = [runner];
  /** Lets this much time pass for every lease and for when the machine was last heard from. */
  const pass = (ms: number) => {
    s.db.prepare('UPDATE jobs SET lease_until=lease_until-? WHERE lease_until IS NOT NULL').run(ms);
    s.db.prepare('UPDATE machines SET last_seen_at=last_seen_at-?').run(ms);
  };
  const sent = (path: string) => calls.filter((c) => c.path === path).map((c) => c.body);
  const theJob = () => one<{ id: string; state: string }>(s.db, 'SELECT id, state FROM jobs ORDER BY created_at, rowid LIMIT 1');
  const close = async () => {
    for (const r of runners) await r.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  };
  return { s, runner, runners, config, calls, net, pass, sent, theJob, close };
}

/** A provider that waits until it is let go or told to stop. */
function waiting() {
  let started = () => {};
  const began = new Promise<void>((r) => { started = r; });
  const adapter: ProviderAdapter = {
    ...fakeAdapter,
    async run(run) {
      await new Promise<void>((done) => { run.signal.addEventListener('abort', () => done(), { once: true }); started(); });
      return { state: 'aborted', text: '', usage: { tokensIn: 0, tokensOut: 0, costEstimated: false }, limitsSeen: [], durationMs: 0 };
    },
  };
  return { adapter, began };
}

/** A client on its own, with a clock that stands still until it is moved, and a server that answers everything with `status`. */
function alone(t: { after(fn: () => void): void }) {
  const dir = tempDir('vibmngr-spool-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const st = { status: 500, now: 1_000_000 };
  const client = new RunnerClient({
    baseUrl: 'http://server', spoolDir: join(dir, 'spool'), now: () => st.now,
    fetch: async () => (st.status === 200 ? json(200, { ok: true }) : json(st.status, { error: 'The server broke.' })),
  });
  return { st, client, spool: join(dir, 'spool') };
}
const passed = { result: { outcome: 'passed' as const } };

test('a finished job whose report is waiting keeps its lease, is not run again, and is recorded once', async (t) => {
  const w = await world(); t.after(w.close);
  assert.equal(await w.runner.runOnce(), true);
  const { id } = w.theJob();
  assert.equal(w.theJob().state, 'leased', 'the server has not heard the result');
  assert.deepEqual(w.runner.client.unfinished(), [id]);

  const lease = w.s.app.engine.leaseMs;
  for (let i = 0; i < 2; i++) {
    w.pass(lease * 0.75);
    await w.runner.beat();
    assert.deepEqual(w.sent('heartbeat').at(-1), { running: [id] });
  }
  assert.deepEqual(expireLeases(w.s.app.engine), [], 'nothing is handed back, although more than a lease time has passed');
  assert.equal(await w.runner.claimOne(), null, 'the work is not handed out again');
  assert.equal(all(w.s.db, 'SELECT id FROM jobs').length, 1);

  w.net.finishFails = false;
  await w.runner.beat();
  await w.runner.beat();
  const accepted = w.calls.filter((c) => c.path === `jobs/${id}/finish` && c.status === 200);
  assert.equal(accepted.length, 1, 'the result is recorded exactly once');
  assert.equal(w.theJob().state, 'done');
  assert.equal(all(w.s.db, 'SELECT id FROM attempts').length, 1);
  assert.equal(w.runner.client.pending(), 0);
  assert.deepEqual(w.sent('heartbeat').at(-1), { running: [] }, 'a sent report holds nothing');
});

test('a runner that starts again with a waiting report says hello with that job, and keeps it', async (t) => {
  const w = await world(); t.after(w.close);
  await w.runner.runOnce();
  const { id } = w.theJob();
  await w.runner.stop();

  const again = new Runner(w.config); w.runners.push(again);
  w.pass(w.s.app.engine.leaseMs * 0.75);
  await again.connect();
  assert.deepEqual(w.sent('hello').at(-1).in_flight, [{ job_id: id }]);
  assert.deepEqual(expireLeases(w.s.app.engine, Date.now() + w.s.app.engine.leaseMs / 2), [], 'hello extended the lease');
  assert.equal(w.theJob().state, 'leased');
});

test('after an hour of the server failing on the result, the job is let go and its lease can run out', async (t) => {
  const w = await world(); t.after(w.close);
  t.mock.method(console, 'error', () => {});
  await w.runner.runOnce();
  const { id } = w.theJob();
  w.net.runnerClockAhead = HOUR;
  await w.runner.beat();
  assert.deepEqual(w.sent('heartbeat').at(-1), { running: [] });
  w.pass(w.s.app.engine.leaseMs + MINUTE);
  assert.deepEqual(expireLeases(w.s.app.engine).map((j) => j.id), [id]);
  assert.equal(w.runner.client.pending(), 1, 'the report itself is still kept');
});

test('the hour is counted on the client\'s clock, from the first failure', async (t) => {
  const { client, st } = alone(t);
  await client.finish('j1', passed);
  st.now += HOUR - 1;
  assert.equal(await client.flush(), false);
  assert.deepEqual(client.unfinished(), ['j1']);
  st.now += 1;
  assert.deepEqual(client.unfinished(), []);
});

test('an earlier report of the job that the server has failed on for an hour lets the job go too', async (t) => {
  const { client, st } = alone(t);
  await client.events('j1', [{ id: 'e1', kind: 'progress', data: { text: 'a' } }]);
  await client.finish('j1', passed);
  st.status = 503; // the server is away: j2's result waits, but the server has not failed on it
  await client.finish('j2', passed);
  assert.deepEqual(client.unfinished().sort(), ['j1', 'j2']);
  st.now += HOUR;
  assert.deepEqual(client.unfinished(), ['j2'], 'only the job that is held up');
});

test('a job with only waiting events or log pieces is not listed', async (t) => {
  const { client } = alone(t);
  await client.events('j1', [{ id: 'e1', kind: 'progress', data: { text: 'a' } }]);
  await client.log('j2', 0, 'text\n');
  assert.equal(client.pending(), 2);
  assert.deepEqual(client.unfinished(), []);
});

test('the id comes from the line, not the cleaned file name, and damaged lines are skipped', async (t) => {
  const { client, spool } = alone(t);
  assert.deepEqual(client.unfinished(), [], 'no spool folder yet');
  await client.finish('job.1', passed);
  appendFileSync(join(spool, 'job_1.jsonl'), 'not json\nnull\n{"op":"finish"}\n{"op":"fini\n');
  await client.finish('job.1', { error: 'Again.' });
  assert.deepEqual(client.unfinished(), ['job.1'], 'listed once, however many results wait');
});

test('an active job that also has a waiting report is sent once', async (t) => {
  const { adapter, began } = waiting();
  const w = await world(adapter); t.after(w.close);
  const job = await w.runner.claimOne(); assert.ok(job);
  await began;
  const { id } = w.theJob();
  await w.runner.client.finish(id, passed);
  assert.deepEqual(w.runner.client.unfinished(), [id]);
  await w.runner.beat();
  assert.deepEqual(w.sent('heartbeat').at(-1), { running: [id] });
});

test('a heartbeat names the running jobs first and never more than 200', async (t) => {
  const { adapter, began } = waiting();
  const w = await world(adapter); t.after(w.close);
  const job = await w.runner.claimOne(); assert.ok(job);
  await began;
  const { id } = w.theJob();
  const spool = join(w.config.home, 'spool');
  mkdirSync(spool, { recursive: true });
  for (let i = 0; i < 205; i++) writeFileSync(join(spool, `w${i}.jsonl`), `${JSON.stringify({ op: 'finish', job: `w${i}`, body: passed })}\n`);
  await w.runner.beat();
  const running: string[] = w.sent('heartbeat').at(-1).running;
  assert.equal(running.length, 200);
  assert.equal(running[0], id);
  assert.equal(w.calls.filter((c) => c.path === 'heartbeat').at(-1)?.status, 200, 'the server takes the list');
  rmSync(spool, { recursive: true, force: true });
});
