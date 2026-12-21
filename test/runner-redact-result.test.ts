// The provider's key never leaves the runner in a result, an event, an error or the log, whatever the adapter did with it.
// The server is real (over HTTP); a thin fetch in front of it hands the job a connection with a key and records what is sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createJoinCode } from '../server/engine/machines.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter, RoleResult } from '../runner/adapters/types.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { all, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

type Hook = (path: string, init: RequestInit | undefined) => Response | undefined | Promise<Response | undefined>;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const KEY = 'sk-test-secret-1234';
const tail = (url: string) => new URL(url).pathname.replace('/api/runner/', '');

async function world(adapter: ProviderAdapter, o: { seed?: boolean } = {}) {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const calls: { path: string; body: any }[] = [];
  const hooks: { before?: Hook } = {};
  const net: typeof fetch = async (input, init) => {
    const path = tail(String(input));
    let body: any; try { body = init?.body && typeof init.body === 'string' ? JSON.parse(init.body) : undefined; } catch { /* a text body */ }
    calls.push({ path, body });
    const early = await hooks.before?.(path, init);
    if (early) return early;
    const res = await fetch(input, init);
    if (path !== 'claim') return res;
    const answer = await res.json() as { job?: Record<string, unknown> };
    if (answer.job) answer.job.connection = { api_key: KEY };
    return json(res.status, answer);
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: adapter.kind, name: 'Test laptop', pollMs: 20, fetch: net,
    adapters: registryOf([adapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  const machineId = one<{ id: string }>(s.db, 'SELECT id FROM machines').id;
  if (o.seed !== false) seedProject(s.db, machineId, { repoUrl: remote.remote, body: 'Make built.txt.' });
  const runner = new Runner(config);
  const count = (p: string) => calls.filter((c) => c.path === p).length;
  const close = async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  };
  return { s, runner, calls, hooks, count, close };
}


const finishes = (w: { calls: { path: string; body: any }[] }) => w.calls.filter((c) => c.path.endsWith('/finish')).map((c) => c.body);
const eventsSent = (w: { calls: { path: string; body: any }[] }) => w.calls.filter((c) => c.path.endsWith('/events')).flatMap((c) => c.body.events);

/** Every row of every table of the server's database, and every log file, as text. */
function everythingStored(w: { s: ReturnType<typeof setup> }): string {
  const tables = all<{ name: string }>(w.s.db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").map((t) => t.name);
  const rows = tables.map((t) => JSON.stringify(all(w.s.db, `SELECT * FROM "${t}"`)));
  const logs = join(w.s.dir, 'logs');
  const files = existsSync(logs) ? readdirSync(logs).flatMap((id) => readdirSync(join(logs, id)).map((f) => readFileSync(join(logs, id, f), 'utf8'))) : [];
  return [...rows, ...files].join('\n');
}

const leaky: ProviderAdapter = {
  ...fakeAdapter,
  models: () => [{ id: `model-for-${KEY}-only`, tier: 'standard', label: 'Leaky', efforts: [] }] as unknown as ReturnType<ProviderAdapter['models']>,
  async run(run): Promise<RoleResult> {
    run.log(`calling with ${KEY} now\n`);
    return { state: 'error', text: `The provider said: bad key ${KEY}, try again`, usage: { tokensIn: 1, tokensOut: 1, costEstimated: false }, limitsSeen: [], durationMs: 1 };
  },
};

test('a result and an event that hold the key arrive without it, and the text around it is kept', async (t) => {
  const w = await world(leaky); t.after(w.close);
  assert.equal(await w.runner.runOnce(), true);
  const sent = finishes(w), events = eventsSent(w);
  assert.equal(sent.length, 1);
  assert.ok(events.length >= 1);
  assert.ok(!JSON.stringify(sent).includes(KEY), 'the finish body has no key');
  assert.ok(!JSON.stringify(events).includes(KEY), 'the events have no key');
  assert.ok(JSON.stringify(sent).includes('bad key ***, try again'), 'the text around the key is kept');
  assert.ok(events.some((e: any) => e.data.model_id === 'model-for-***-only'));
  assert.ok(!everythingStored(w).includes(KEY), 'no table and no log holds the key');
  assert.ok(everythingStored(w).includes('***'));
  assert.equal(one<{ n: number }>(w.s.db, 'SELECT COUNT(*) AS n FROM jobs').n, 1);
});

test('an adapter that throws an error with the key in it: the error, the log and the database hold no key', async (t) => {
  const w = await world({ ...fakeAdapter, async run() { throw new Error(`Provider refused ${KEY} at once`); } }); t.after(w.close);
  assert.equal(await w.runner.runOnce(), true);
  const sent = finishes(w);
  assert.deepEqual(sent, [{ error: 'Provider refused *** at once' }]);
  const job = one<{ id: string }>(w.s.db, 'SELECT id FROM jobs');
  const log = readFileSync(join(w.s.dir, 'logs', job.id, 'job.log'), 'utf8');
  assert.match(log, /runner error: Provider refused \*\*\* at once/);
  assert.ok(!log.includes(KEY));
  assert.ok(!everythingStored(w).includes(KEY), 'no table and no log holds the key');
});

test('a result with no key in it arrives unchanged', async (t) => {
  const result = { outcome: 'ok', head_sha: 'a'.repeat(40), base_sha: 'b'.repeat(40), files_changed: ['built.txt'], detail: 'All good.' };
  const { redactDeep } = await import('../runner/process.ts');
  assert.deepEqual(redactDeep(result, [KEY]), result);
  assert.notEqual(redactDeep(result, [KEY]), result, 'it is a copy');
  const clean: ProviderAdapter = { ...leaky, models: () => fakeAdapter.models(), async run(): Promise<RoleResult> {
    return { state: 'error', text: 'The provider said: try again later.', usage: { tokensIn: 1, tokensOut: 1, costEstimated: false }, limitsSeen: [], durationMs: 1 };
  } };
  const w = await world(clean); t.after(w.close);
  assert.equal(await w.runner.runOnce(), true);
  const sent = finishes(w);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].result.detail, 'The provider said: try again later.');
  assert.ok(!JSON.stringify([sent, eventsSent(w)]).includes('***'), 'nothing was replaced');
});
