// A wrong address says what to check when a computer joins, when its key is checked, and while the runner runs, also when
// a web page answers as if all went well. The server is a stand-in: played by a fetch, or a small web server.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { words } from '../shared/words.ts';
import { tempDir } from './helpers/git.ts';

const TOKEN = 'vmr_madeUpTokenForThisTest_0123456789';
const CODE = 'MADE-UP-JOIN-CODE';
const ADDRESS = 'http://vibmngr.example:3210';
const SIGNED_IN = 'http://someone:s3cretPass@vibmngr.example:3210/';
const WRONG = words('runner_wrong_address', { address: ADDRESS }).plain;
const AWAY = words('runner_server_away', { address: ADDRESS }).plain;
const BACK = words('runner_server_back', { address: ADDRESS }).plain;
const SECRETS = new RegExp(`someone|s3cretPass|${TOKEN}|${CODE}`);

type Call = 'hello' | 'claim' | 'heartbeat';
type Answer = 'ok' | 'away' | 'missing' | 'page' | 'otherJson';
const ok: Record<Call, unknown> = { hello: { discard: [] }, claim: { job: null }, heartbeat: { commands: [] } };
const page = () => new Response('<h1>Sign in to the network</h1>', { status: 200, headers: { 'content-type': 'text/html' } });
const missing = () => new Response('<h1>Not Found</h1>', { status: 404 });

function world(t: TestContext, o: { quiet?: boolean; heartbeatMs?: number; adapter?: ProviderAdapter; job?: unknown } = {}) {
  const logged: string[] = [];
  t.mock.method(console, 'error', (...a: unknown[]) => { logged.push(a.join(' ')); });
  const home = tempDir('vibmngr-wrong-');
  writeFileSync(join(home, 'token'), `${TOKEN}\n`, { mode: 0o600 });
  const clock = { now: 1_000_000 };
  const server: Record<Call, Answer> = { hello: 'ok', claim: 'ok', heartbeat: 'ok' };
  const count: Record<Call, number> = { hello: 0, claim: 0, heartbeat: 0 };
  const net: typeof fetch = async (input) => {
    const path = String(input).split('/api/runner/')[1] as Call;
    if (!(path in count)) return Response.json({ ok: true, discard: [] });
    count[path]++;
    clock.now += 60_000; // a minute passes with every request
    const answer = server[path];
    if (answer === 'away') throw new TypeError('fetch failed');
    if (answer === 'page') return page();
    if (answer === 'missing') return missing();
    return Response.json(answer === 'otherJson' ? { status: 'up' } : ok[path]);
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: SIGNED_IN }).config, home, tokenFile: join(home, 'token'), adapter: fakeAdapter.kind,
    name: 'Test laptop', pollMs: 1, heartbeatMs: o.heartbeatMs ?? 600_000, fetch: net, adapters: registryOf([o.adapter ?? fakeAdapter]), now: () => clock.now,
    sandbox: { available: () => false, allowUnsandboxed: true }, quietWhenRefused: o.quiet,
  };
  const runner = new Runner(config);
  t.after(async () => { await runner.stop(); rmSync(home, { recursive: true, force: true }); });
  /** Sets the answers and waits for this many more tries of `call`. */
  const rounds = async (answers: Partial<Record<Call, Answer>>, n = 3, call: Call = 'hello') => {
    Object.assign(server, answers);
    const until = count[call] + n;
    for (let i = 0; i < 1500 && count[call] < until; i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(count[call] >= until, `gave up waiting for ${call}`);
  };
  const claim = () => runner.claimOne().catch(() => null);
  return { runner, server, count, logged, rounds, claim, config, home };
}

const joining = (t: TestContext, net: typeof fetch) => {
  const home = tempDir('vibmngr-join-');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const config: RunnerConfig = { ...configFromArgs([], { VIBMNGR_SERVER: SIGNED_IN }).config, home, tokenFile: join(home, 'token'), fetch: net };
  return config;
};

test('joining where something else answers ends with what to check, and keeps no token', async (t) => {
  for (const answer of [missing, page, () => Response.json({ status: 'up' })]) {
    const config = joining(t, async () => answer());
    await assert.rejects(joinServer(config, CODE), (e: Error) => {
      assert.equal(e.message, WRONG);
      assert.doesNotMatch(e.message, SECRETS);
      return true;
    });
    assert.equal(existsSync(config.tokenFile), false);
  }
});

test("joining: VibMngr's refusal of a code and a server that is away keep their sentences", async (t) => {
  const refusal = words('runner_join_wrong_code');
  const refused = joining(t, async () => Response.json({ error: refusal.plain, code: 'runner_join_wrong_code', tech: refusal.tech }, { status: 401 }));
  await assert.rejects(joinServer(refused, CODE), { message: refusal.plain });
  for (const net of [async () => { throw new TypeError('fetch failed'); }, async () => new Response('', { status: 502 })]) {
    await assert.rejects(joinServer(joining(t, net), CODE), /^Error: VibMngr did not answer at /);
  }
});

test('--check-key where something else answers says what to check, and does not say the key was refused', async (t) => {
  let status = 404;
  const server = createServer((_req, res) => { res.writeHead(status, { 'content-type': 'text/html' }); res.end('<h1>Hello</h1>'); });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const home = tempDir('vibmngr-check-');
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(home, { recursive: true, force: true }); });
  writeFileSync(join(home, 'token'), `${TOKEN}\n`, { mode: 0o600 });
  const address = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('VIBMNGR_')));
  for (status of [404, 200]) {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../runner/index.ts', import.meta.url)), '--check-key', '--home', home, '--server', `http://${address}`], { env });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const exit = await new Promise<number | null>((done) => child.on('close', done));
    assert.equal(out.trim(), words('runner_wrong_address', { address: `http://${address}` }).plain, `${status}`);
    assert.ok(exit !== 0 && exit !== 3 && exit !== null, `exit ${exit}`);
  }
});

test('ten rounds of web pages say it once and nothing else', async (t) => {
  const w = world(t);
  w.server.hello = 'page';
  w.runner.begin();
  await w.rounds({}, 10);
  await w.runner.stop();
  assert.deepEqual(w.logged, [WRONG]);
  assert.doesNotMatch(w.logged.join('\n'), SECRETS);
});

test('many heartbeats answered 404 or with a page while a job runs say it once, without the raw line', async (t) => {
  for (const answer of ['missing', 'page'] as const) {
    let started = () => {};
    let ended = false;
    const began = new Promise<void>((r) => { started = r; });
    const waiting: ProviderAdapter = {
      ...fakeAdapter,
      async run(run) {
        started();
        await new Promise<void>((done) => run.signal.addEventListener('abort', () => done(), { once: true }));
        ended = true;
        return { state: 'aborted', text: '', usage: { tokensIn: 0, tokensOut: 0, costEstimated: false }, limitsSeen: [], durationMs: 0 };
      },
    };
    const w = world(t, { heartbeatMs: 2, adapter: waiting });
    // A plain-words job is the smallest one that keeps a provider running: it needs no repository.
    let given = false;
    const send = w.config.fetch!;
    w.config.fetch = async (input, init) => {
      if (!given && String(input).endsWith('/claim')) {
        given = true;
        return Response.json({ job: { id: 'job-1', payload: { kind: 'role', role_name: 'plain', role: { provider_kind: fakeAdapter.kind, tier: 'small', effort: 'low' }, prompt: 'Wait.', schema: {}, max_seconds: 60, max_usd: null } } });
      }
      return send(input, init);
    };
    const runner = new Runner(w.config);
    t.after(() => runner.stop());
    runner.begin();
    await Promise.race([began, new Promise((_, no) => setTimeout(() => no(new Error('the job never started')), 10_000).unref())]);
    await w.rounds({}, 3, 'heartbeat');
    await w.rounds({ heartbeat: answer }, 10, 'heartbeat');
    assert.equal(ended, false, 'the job was running all along');
    await runner.stop();
    assert.deepEqual(w.logged.filter((line) => line.startsWith('heartbeat:')), [], answer);
    assert.deepEqual(w.logged.filter((line) => line === WRONG), [WRONG], answer);
    t.mock.restoreAll();
  }
});

test('a claim answered wrongly between good heartbeats is said once, and once more after a good claim', async (t) => {
  for (const answer of ['missing', 'page'] as const) {
    const w = world(t);
    const round = async () => { await w.claim(); await w.runner.beat(); };
    w.server.claim = answer;
    for (let i = 0; i < 5; i++) await round();
    assert.deepEqual(w.logged, [WRONG], answer);
    w.server.claim = 'ok';
    await round();
    w.server.claim = answer;
    await round(); await round();
    assert.deepEqual(w.logged, [WRONG, WRONG], answer);
    t.mock.restoreAll();
  }
});

test('a good hello does not end it for a heartbeat, and it is said once for all three calls together', async (t) => {
  const w = world(t);
  await w.claim();
  w.server.heartbeat = 'page';
  for (let i = 0; i < 3; i++) { await w.runner.beat(); await w.claim(); }
  assert.ok(w.count.hello > 1);
  w.server.hello = 'missing';
  await w.runner.beat();
  await w.claim();
  assert.deepEqual(w.logged, [WRONG]);
});

test('with the quiet setting nothing new is printed', async (t) => {
  const w = world(t, { quiet: true });
  await w.claim();
  for (const answer of ['page', 'missing'] as const) {
    w.server.heartbeat = answer;
    await w.runner.beat();
  }
  w.server.claim = 'page';
  await w.claim();
  assert.deepEqual(w.logged, ['heartbeat: The server refused the request (404).']);
});

test('after a long absence, a page or another service neither says the server is back nor starts the absence again', async (t) => {
  for (const answer of ['page', 'otherJson'] as const) {
    const w = world(t);
    w.server.hello = 'away';
    for (let i = 0; i < 7; i++) await w.claim();
    assert.deepEqual(w.logged, [AWAY]);
    w.server.hello = answer;
    for (let i = 0; i < 7; i++) await w.claim();
    w.server.hello = 'away';
    for (let i = 0; i < 7; i++) await w.claim();
    assert.deepEqual(w.logged, [AWAY, WRONG], answer);
    w.server.hello = 'ok';
    await w.claim(); await w.claim();
    assert.deepEqual(w.logged, [AWAY, WRONG, BACK], answer);
    t.mock.restoreAll();
  }
});

test('the technical wording says which answer it was', () => {
  const plain = words('runner_wrong_address', { address: ADDRESS }).plain;
  assert.equal(words('runner_wrong_address', { address: ADDRESS }).tech, `${ADDRESS} answered 404 to the runner's hello, so no VibMngr server is at this address or path`);
  const forPage = words('runner_wrong_address', { address: ADDRESS, page: true });
  assert.equal(forPage.tech, `${ADDRESS} answered with something that is not VibMngr's data, so no VibMngr server is at this address or path`);
  assert.equal(forPage.plain, plain);
});
