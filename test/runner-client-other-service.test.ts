// Another web service, or a proxy, can answer 200 with JSON of its own. Only an answer with what VibMngr always sends
// counts: otherwise a report is kept and sent again, and any other call hears that VibMngr did not answer.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { NotAnAnswer, RunnerClient, Unreachable } from '../runner/client.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { RunnerEvent } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const ADDRESS = 'http://server';
const json = (body: unknown, status = 200) => Response.json(body, { status });
const ev = (text: string): RunnerEvent => ({ id: crypto.randomUUID(), kind: 'progress', data: { text } });
const HELLO = { version: '1', os: 'linux', cores: 1, mem_mb: 1, providers: [], in_flight: [] };
const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };

/** A client in front of a server that another service may stand in for. `taken` is what reached the server, in order. */
function world(t: TestContext) {
  const dir = tempDir('vibmngr-other-service-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const st: { instead?: unknown; log: string } = { log: '' };
  const taken: string[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    if (st.instead !== undefined) return json(st.instead);
    const path = new URL(String(input)).pathname.replace('/api/runner/jobs/', '');
    if (path.endsWith('/log')) {
      st.log += String(init?.body);
      taken.push(`${path} ${String(init?.body)}`);
    } else if (path.endsWith('/events')) {
      for (const e of (JSON.parse(String(init?.body)) as { events: RunnerEvent[] }).events) taken.push(`${path} ${(e.data as { text: string }).text}`);
    } else taken.push(path);
    return json({ ok: true });
  };
  const client = new RunnerClient({ baseUrl: ADDRESS, token: 'made-up-token', spoolDir: join(dir, 'spool'), fetch: fetchFn });
  return { st, taken, fetchFn, client };
}

const report = async (client: RunnerClient) => {
  await client.events('j1', [ev('one'), ev('two')]);
  await client.log('j1', 0, 'first\n');
  await client.log('j1', 6, 'second\n');
  await client.finish('j1', { result: { outcome: 'passed' } });
};
const ALL = ['j1/events one', 'j1/events two', 'j1/log first\n', 'j1/log second\n', 'j1/finish'];

test("with another service's JSON as the answer, a job's reports are kept, and arrive in order, each once", async (t) => {
  const w = world(t);
  w.st.instead = { status: 'ok' };
  await report(w.client);
  assert.equal(w.client.pending(), 4);
  assert.deepEqual(w.client.unfinished(), ['j1']);
  w.st.instead = undefined;
  assert.equal(await w.client.flush(), true);
  assert.deepEqual(w.taken, ALL);
  assert.equal(w.st.log, 'first\nsecond\n');
  assert.equal(await w.client.flush(), true);
  assert.deepEqual(w.taken, ALL, 'nothing is sent a second time');
});

test("reports that already wait stay when a flush meets another service's answer", async (t) => {
  const w = world(t);
  w.st.instead = {};
  await report(w.client);
  w.st.instead = { status: 'ok' };
  assert.equal(await w.client.flush(), false);
  assert.equal(w.client.pending(), 4);
  assert.deepEqual(w.taken, []);
  w.st.instead = undefined;
  assert.equal(await w.client.flush(), true);
  assert.deepEqual(w.taken, ALL);
});

test('a report counts as taken only when ok is true', async (t) => {
  for (const instead of [{}, { ok: false }, { ok: 'true' }, { ok: 1 }]) {
    const w = world(t);
    w.st.instead = instead;
    await report(w.client);
    assert.equal(w.client.pending(), 4, JSON.stringify(instead));
    assert.equal(await w.client.flush(), false, JSON.stringify(instead));
    assert.equal(w.client.pending(), 4, JSON.stringify(instead));
  }
});

test('every other call hears that VibMngr did not answer, and none of what did', async (t) => {
  const SECRET = 'TEXT-OF-THE-ANSWER';
  const w = world(t);
  type Call = () => Promise<unknown>;
  const calls: [string, Call, unknown[]][] = [
    ['hello', () => w.client.hello(HELLO), [{ discard: SECRET }]],
    ['claim', () => w.client.claim(SLOTS), [
      { job: SECRET }, { job: [] }, { job: { id: SECRET } }, { job: { payload: {} } },
      { job: { id: 5, payload: {} } }, { job: { id: SECRET, payload: SECRET } },
    ]],
    ['heartbeat', () => w.client.heartbeat([]), [{ commands: { note: SECRET } }]],
    ['worktrees', () => w.client.worktrees([]), [{ discard: SECRET }]],
    ['join', () => RunnerClient.join(ADDRESS, { code: 'vmj_code', name: 'Laptop' }, w.fetchFn), [{ token: '' }, { token: [SECRET] }]],
  ];
  for (const [what, call, wrong] of calls) {
    for (const instead of [{}, { status: SECRET }, ...wrong]) {
      w.st.instead = instead;
      await assert.rejects(call(), (e: unknown) => {
        assert.ok(e instanceof NotAnAnswer && e instanceof Unreachable, `${what} ${JSON.stringify(instead)}`);
        assert.equal(e.message, `Something other than VibMngr answered at ${ADDRESS}.`);
        return true;
      }, `${what} ${JSON.stringify(instead)}`);
    }
  }
});

test('a claim answered with no job is an answer', async (t) => {
  const w = world(t);
  w.st.instead = { job: null };
  assert.deepEqual(await w.client.claim(SLOTS), { job: null });
});

/** The real server on a port of its own, and what starting a runner against it needs. */
async function realServer(t: TestContext) {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  t.after(async () => {
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  });
  return { s, remote, home, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test("the real server's answers pass for every call", async (t) => {
  const { s, remote, home, url } = await realServer(t);
  const joined = await RunnerClient.join(url, { code: createJoinCode(s.db).code, name: 'Test laptop' });
  const client = new RunnerClient({ baseUrl: url, token: joined.token, spoolDir: join(home, 'spool') });
  assert.ok(Array.isArray((await client.hello(HELLO)).discard));
  assert.equal((await client.claim(SLOTS)).job, null);
  seedProject(s.db, joined.machine_id, { repoUrl: remote.remote, body: 'Make built.txt.' });
  const { job } = await client.claim(SLOTS);
  assert.ok(job);
  assert.deepEqual((await client.heartbeat([job.id])).commands, []);
  assert.deepEqual((await client.worktrees([])).discard, []);
  await client.events(job.id, [ev('one')]);
  await client.log(job.id, 0, 'first\n');
  await client.finish(job.id, { error: 'made up' });
  await client.finish(job.id, { error: 'made up' }); // the second one is ignored, and still taken
  assert.equal(client.pending(), 0);
});

test('a runner that meets empty objects says once what to check, and gets its job once the server is back', async (t) => {
  const logged: string[] = [];
  t.mock.method(console, 'error', (...a: unknown[]) => { logged.push(a.join(' ')); });
  const { s, remote, home, url } = await realServer(t);
  const inTheWay = new Set(['hello', 'claim', 'heartbeat']);
  const met: Record<string, number> = { hello: 0, claim: 0, heartbeat: 0 };
  let finished = false;
  const net: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace('/api/runner/', '');
    if (inTheWay.has(path)) {
      // Three times each, then this call reaches the server again.
      if (++met[path]! === 3) inTheWay.delete(path);
      return json({});
    }
    const res = await fetch(input, init);
    if (path.endsWith('/finish')) finished = true;
    return res;
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: fakeAdapter.kind, name: 'Test laptop', pollMs: 5, fetch: net,
    adapters: registryOf([fakeAdapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  seedProject(s.db, one<{ id: string }>(s.db, 'SELECT id FROM machines').id, { repoUrl: remote.remote, body: 'Make built.txt.' });
  const runner = new Runner(config);
  t.after(() => runner.stop());
  for (let i = 0; i < 3; i++) await runner.beat();
  runner.begin();
  // 30 seconds at most, looked at every 20 ms.
  for (let i = 0; i < 1500 && !finished; i++) await new Promise((r) => setTimeout(r, 20));
  await runner.idle();
  await runner.stop();
  assert.deepEqual(met, { hello: 3, claim: 3, heartbeat: 3 });
  assert.equal(one<{ state: string }>(s.db, "SELECT state FROM jobs WHERE kind='build'").state, 'done');
  assert.deepEqual(logged, [words('runner_wrong_address', { address: url }).plain]);
});
