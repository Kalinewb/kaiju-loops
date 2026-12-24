// A computer that cannot reach VibMngr for 5 minutes says so once, and once more when it is back. A refusal that will not
// go away by itself (403) is printed once while it stands. The clock is made, and the server is played by a fetch.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Runner, configFromArgs } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { words } from '../shared/words.ts';
import { tempDir } from './helpers/git.ts';

const TOKEN = 'vmr_madeUpTokenForThisTest_0123456789';
const ADDRESS = 'http://vibmngr.example:3210';
const AWAY = words('runner_server_away', { address: ADDRESS }).plain;
const BACK = words('runner_server_back', { address: ADDRESS }).plain;
const NO_HTTPS = 'Tokens are only accepted over HTTPS when you are not on your home network.';
const MINUTE = 60_000;

type Call = 'hello' | 'claim' | 'heartbeat';
/** 'away' is no connection at all; a number is the status the server answers. */
type Answer = 'away' | number;
const ok: Record<Call, unknown> = { hello: { discard: [] }, claim: { job: null }, heartbeat: { commands: [] } };

function world(t: TestContext, o: { server?: string; quiet?: boolean } = {}) {
  const logged: string[] = [];
  t.mock.method(console, 'error', (...a: unknown[]) => { logged.push(a.join(' ')); });
  const home = tempDir('vibmngr-away-');
  writeFileSync(join(home, 'token'), `${TOKEN}\n`, { mode: 0o600 });
  const clock = { now: 1_000_000 };
  /** What every call gets; `next` holds the answers of single calls to come, used first. */
  const server: { all: Answer; refusal: string; next: Partial<Record<Call, Answer[]>> } = { all: 200, refusal: NO_HTTPS, next: {} };
  const count: Record<Call, number> = { hello: 0, claim: 0, heartbeat: 0 };
  const net: typeof fetch = async (input) => {
    const path = String(input).split('/api/runner/')[1] as Call;
    count[path]++;
    const answer = server.next[path]?.shift() ?? server.all;
    if (answer === 'away') throw new TypeError('fetch failed');
    return new Response(JSON.stringify(answer === 200 ? ok[path] : { error: server.refusal }), { status: answer });
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: o.server ?? ADDRESS }).config, home, tokenFile: join(home, 'token'), adapter: fakeAdapter.kind,
    name: 'Test laptop', pollMs: 2, heartbeatMs: 600_000, fetch: net, adapters: registryOf([fakeAdapter]), now: () => clock.now,
    sandbox: { available: () => false, allowUnsandboxed: true }, quietWhenRefused: o.quiet,
  };
  const runner = new Runner(config);
  t.after(async () => { await runner.stop(); rmSync(home, { recursive: true, force: true }); });
  const claim = () => runner.claimOne().catch(() => null);
  /** One heartbeat and one claim, `minutes` after the round before. */
  const round = async (minutes = 0) => { clock.now += minutes * MINUTE; await runner.beat(); await claim(); };
  return { runner, clock, server, count, logged, claim, round };
}

async function until(what: string, cond: () => boolean) {
  for (let i = 0; i < 1500 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), `gave up waiting until ${what}`);
}

test('the sentences name the address and say what to check, in both wordings', () => {
  assert.equal(AWAY, `VibMngr has not answered at ${ADDRESS} for 5 minutes. Check that this address is right, that VibMngr is running, and that this computer can reach it over the network. This computer keeps trying.`);
  assert.equal(BACK, `VibMngr answers again at ${ADDRESS}.`);
  assert.match(words('runner_server_away', { address: ADDRESS }).tech, /vibmngr\.example.*5 min.*keeps trying/);
});

test('nothing is said just before 5 minutes, one sentence after it, and no second one an hour later', async (t) => {
  const w = world(t);
  w.server.all = 'away';
  await w.claim();
  w.clock.now += 5 * MINUTE - 1;
  await w.claim();
  assert.deepEqual(w.logged, []);
  w.clock.now += 1;
  await w.claim();
  assert.deepEqual(w.logged, [AWAY]);
  await w.round(60);
  assert.deepEqual(w.logged, [AWAY]);
});

test('a short absence says nothing, and each absence is timed from its own start', async (t) => {
  const w = world(t);
  await w.round();
  w.clock.now += 60 * MINUTE; // nothing was asked for an hour, as when the computer slept
  w.server.all = 'away';
  await w.round();
  await w.round(4);
  w.server.all = 200;
  await w.round();
  w.server.all = 503;
  await w.round(4);
  assert.deepEqual(w.logged, []);
});

test('a server that is not ready for 5 minutes counts as not answering', async (t) => {
  const w = world(t);
  w.server.all = 502;
  await w.round();
  await w.round(5);
  assert.deepEqual(w.logged, [AWAY]);
});

test('when the server answers there is one line, and a later long absence is said again', async (t) => {
  const w = world(t);
  w.server.all = 'away';
  await w.round();
  await w.round(5);
  w.server.all = 200;
  await w.round(1);
  await w.round(1);
  assert.deepEqual(w.logged, [AWAY, BACK]);
  w.server.all = 'away';
  await w.round(1);
  await w.round(5);
  w.server.all = 200;
  await w.round();
  assert.deepEqual(w.logged, [AWAY, BACK, AWAY, BACK]);
});

test('heartbeats and claims that both fail give one sentence, not two', async (t) => {
  const w = world(t);
  await w.runner.connect();
  w.server.all = 'away';
  w.runner.begin();
  await until('a claim has failed', () => w.count.claim + w.count.hello >= 2);
  await w.runner.beat();
  w.clock.now += 5 * MINUTE;
  const hellos = w.count.hello;
  await until('more claims have failed', () => w.count.hello >= hellos + 3);
  await w.runner.beat();
  await w.runner.stop();
  assert.deepEqual(w.logged, [AWAY]);
});

test('the same 403 over many rounds is printed once, and again after an answered request in between', async (t) => {
  const w = world(t);
  w.server.next.claim = Array<Answer>(8).fill(403);
  w.server.next.heartbeat = [403, 403];
  await w.runner.beat();
  w.runner.begin();
  await until('some claims have been refused', () => w.count.claim >= 3);
  await w.runner.beat();
  await until('a claim is answered again', () => w.count.claim >= 10);
  await w.runner.stop();
  assert.deepEqual(w.logged, [`heartbeat: ${NO_HTTPS}`], 'once for heartbeats and claims together');
  w.server.all = 403;
  await w.runner.beat();
  await w.runner.beat();
  assert.deepEqual(w.logged, [`heartbeat: ${NO_HTTPS}`, `heartbeat: ${NO_HTTPS}`]);
});

test('a 403 with another text is printed, and an answered heartbeat ends a refusal', async (t) => {
  const w = world(t);
  w.server.next.heartbeat = [403, 403, 403, 403, 200, 403];
  await w.runner.beat();
  await w.runner.beat();
  w.server.refusal = 'This token does not belong to a machine.';
  await w.runner.beat();
  await w.runner.beat();
  await w.runner.beat();
  await w.runner.beat();
  assert.deepEqual(w.logged, [`heartbeat: ${NO_HTTPS}`, 'heartbeat: This token does not belong to a machine.', 'heartbeat: This token does not belong to a machine.']);
});

test('the quiet setting prints none of these', async (t) => {
  const w = world(t, { quiet: true });
  w.server.all = 'away';
  await w.round();
  await w.round(6);
  w.server.all = 200;
  await w.round();
  w.server.all = 403;
  w.runner.begin();
  const claims = w.count.claim + w.count.hello;
  await until('the loop has been refused', () => w.count.claim + w.count.hello >= claims + 3);
  await w.runner.beat();
  await w.runner.stop();
  assert.deepEqual(w.logged, []);
});

test('neither the key nor a password in the address is in any line', async (t) => {
  for (const server of ['http://someone:s3cretPass@vibmngr.example:3210/', 'http://someone:p@ss/word@vibmngr.example:3210']) {
    const w = world(t, { server });
    w.server.all = 'away';
    await w.round();
    await w.round(5);
    w.server.all = 200;
    await w.round();
    assert.deepEqual(w.logged, [AWAY, BACK]);
    assert.doesNotMatch(w.logged.join('\n'), new RegExp(`${TOKEN}|someone|s3cretPass|ss/word`));
    t.mock.restoreAll();
  }
});
