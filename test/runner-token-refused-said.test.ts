// A computer whose token the server refuses says so once in its journal, with what to do, and not again while that
// refusal stands. The server is played by a fetch that answers what each case asks for; nothing goes over the network.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { Runner, configFromArgs } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { startSampleRunner } from '../runner/sample-runner.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { words } from '../shared/words.ts';
import { tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

const TOKEN = 'vmr_madeUpTokenForThisTest_0123456789';
const SAID = words('runner_token_refused').plain;
const LOCKED = 'Too many unknown or revoked access tokens came from this address.';

type Call = 'hello' | 'claim' | 'heartbeat';
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const ok: Record<Call, unknown> = { hello: { discard: [] }, claim: { job: null }, heartbeat: { commands: [] } };

/** A runner with a fake server. `answers` gives the status of each call to come (200 once a list is used up). */
function world(t: TestContext) {
  const logged: string[] = [];
  t.mock.method(console, 'error', (...a: unknown[]) => { logged.push(a.join(' ')); });
  const home = tempDir('vibmngr-refused-');
  writeFileSync(join(home, 'token'), `${TOKEN}\n`, { mode: 0o600 });
  const answers: Record<Call, number[]> = { hello: [], claim: [], heartbeat: [] };
  const count: Record<Call, number> = { hello: 0, claim: 0, heartbeat: 0 };
  const net: typeof fetch = async (input) => {
    const path = new URL(String(input)).pathname.replace('/api/runner/', '') as Call;
    count[path]++;
    const status = answers[path].shift() ?? 200;
    if (status === 200) return json(200, ok[path]);
    if (status === 0) throw new TypeError('fetch failed');
    return json(status, { error: status === 429 ? LOCKED : status === 401 ? 'This access token is not valid.' : 'The server broke.' });
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: 'http://127.0.0.1:1' }).config, home, tokenFile: join(home, 'token'), adapter: fakeAdapter.kind,
    name: 'Test laptop', pollMs: 2, heartbeatMs: 600_000, fetch: net, adapters: registryOf([fakeAdapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  const runner = new Runner(config);
  t.after(async () => { await runner.stop(); rmSync(home, { recursive: true, force: true }); });
  return { runner, answers, count, logged };
}

async function until(what: string, cond: () => boolean) {
  for (let i = 0; i < 1500 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), `gave up waiting until ${what}`);
}
const times = (n: number, status: number) => Array<number>(n).fill(status);

test('the sentence says what is wrong and what to do, in both wordings', () => {
  assert.equal(SAID, 'VibMngr does not accept the key of this computer any more, so it gets no work. Open Loops in VibMngr, then Machines, press "Add a machine" and run the new line on this computer.');
  assert.match(words('runner_token_refused').tech, /401.*keeps asking/);
});

test('many refused claims in a row give the sentence once, and the runner keeps asking', async (t) => {
  const w = world(t);
  w.answers.claim.push(...times(12, 401));
  w.runner.begin();
  await until('a claim is answered again', () => w.count.claim >= 14);
  assert.deepEqual(w.logged, [SAID]);
});

test('refused heartbeats give the sentence once, with no heartbeat line', async (t) => {
  const w = world(t);
  w.answers.heartbeat.push(401, 401, 401, 429);
  for (let i = 0; i < 4; i++) await w.runner.beat();
  assert.deepEqual(w.logged, [SAID]);
});

test('claims and heartbeats together still give the sentence once', async (t) => {
  const w = world(t);
  w.answers.claim.push(...times(6, 401));
  w.answers.heartbeat.push(401, 401, 401);
  await w.runner.beat();
  w.runner.begin();
  await until('some claims have been refused', () => w.count.claim >= 3);
  await w.runner.beat();
  await until('all the refused claims have been made', () => w.count.claim >= 6);
  await w.runner.stop();
  await w.runner.beat();
  assert.deepEqual(w.logged, [SAID]);
});

test('429 answers after a 401 print nothing more, from claims and hellos too', async (t) => {
  const w = world(t);
  w.answers.claim.push(401, 429, 429);
  w.answers.hello.push(200, 200, 429, 429, 401);
  w.answers.heartbeat.push(429, 429);
  w.runner.begin();
  await until('a claim is answered again', () => w.count.claim >= 4);
  await w.runner.stop();
  assert.deepEqual(w.logged, [SAID]);
});

test('a 429 with no refusal before it is printed as before, and so are other errors', async (t) => {
  const w = world(t);
  w.answers.claim.push(429, 429);
  w.answers.heartbeat.push(429, 500);
  w.runner.begin();
  await until('a claim is answered again', () => w.count.claim >= 3);
  await w.runner.stop();
  await w.runner.beat();
  await w.runner.beat();
  assert.deepEqual(w.logged, [LOCKED, LOCKED, `heartbeat: ${LOCKED}`, 'heartbeat: The server broke.']);
});

test('after an answered claim a new refusal is said again', async (t) => {
  const w = world(t);
  w.answers.claim.push(401, 401, 200, 401, 401);
  w.runner.begin();
  await until('a claim is answered after the second refusal', () => w.count.claim >= 6);
  assert.deepEqual(w.logged, [SAID, SAID]);
});

test('after an answered heartbeat a new refusal is said again; a server that is away does not end a refusal', async (t) => {
  const w = world(t);
  w.answers.heartbeat.push(401, 0, 401, 200, 401);
  for (let i = 0; i < 3; i++) await w.runner.beat();
  assert.deepEqual(w.logged, [SAID], 'the server being away changes nothing');
  await w.runner.beat();
  await w.runner.beat();
  assert.deepEqual(w.logged, [SAID, SAID]);
});

test('when hello is answered and each claim is refused, the sentence still comes once', async (t) => {
  const w = world(t);
  w.answers.claim.push(...times(8, 401));
  w.runner.begin();
  await until('eight claims have been refused', () => w.count.claim >= 9);
  assert.ok(w.count.hello >= 9, 'each claim had an answered hello before it');
  assert.deepEqual(w.logged, [SAID]);
});

test('the line never holds the token', async (t) => {
  const w = world(t);
  w.answers.claim.push(401);
  w.answers.heartbeat.push(401);
  w.runner.begin();
  await until('a claim is answered again', () => w.count.claim >= 2);
  await w.runner.beat();
  assert.ok(w.logged.length > 0);
  assert.ok(!w.logged.join('\n').includes(TOKEN), w.logged.join('\n'));
});

test('the sample runner VibMngr starts itself says nothing when its key is removed', async (t) => {
  const logged: string[] = [];
  for (const out of ['error', 'warn'] as const) t.mock.method(console, out, (...a: unknown[]) => { logged.push(a.join(' ')); });
  const s = setup();
  let claims = 0;
  const http = serve({
    fetch: (req, env) => { if (req.url.endsWith('/api/runner/claim')) claims++; return s.app.fetch(req, env); },
    port: 0, hostname: '127.0.0.1',
  });
  await new Promise<void>((done) => http.once('listening', done));
  const folder = tempDir('vibmngr-refused-sample-');
  const sample = await startSampleRunner({ folder, server: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, joinCode: createJoinCode(s.db).code, pollMs: 5 });
  t.after(async () => {
    await sample.stop();
    (http as unknown as { closeAllConnections(): void }).closeAllConnections();
    await new Promise<void>((done) => http.close(() => done()));
    s.close();
    rmSync(folder, { recursive: true, force: true });
  });
  await until('it has asked for work', () => claims >= 1);
  s.db.prepare("DELETE FROM api_tokens WHERE scope='runner'").run();
  // Heartbeats are refused now, and after a few of them the answer is 429, whether or not the loop gets to a claim.
  for (let i = 0; i < 8; i++) await sample.runner.beat();
  await sample.stop();
  assert.deepEqual(logged, []);
});
