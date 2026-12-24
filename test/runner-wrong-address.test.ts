// An address where something answers that is not VibMngr is said once, with what to check, and not the raw line every
// round. The clock is made, and the server is a stand-in played by a fetch.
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
const SIGNED_IN = 'http://someone:s3cretPass@vibmngr.example:3210/';
const WRONG = words('runner_wrong_address', { address: ADDRESS }).plain;
const RAW = 'The server refused the request (404).';
const GONE = words('runner_job_task_gone');

type Call = 'hello' | 'claim' | 'heartbeat';
/** 'away' is no connection; 'other' is another web service's 404; 'gone' is one of VibMngr's own 404 refusals. */
type Answer = 'ok' | 'away' | 'other' | 'otherJson' | 'gone' | 'elsewhere';
const ok: Record<Call, unknown> = { hello: { discard: [] }, claim: { job: null }, heartbeat: { commands: [] } };
const ELSEWHERE = 'This address is not part of VibMngr. If a program sent it, update that program or check the address it uses.';

function answerOf(answer: Answer, path: Call): Response {
  if (answer === 'ok') return Response.json(ok[path]);
  if (answer === 'other') return new Response('<h1>Not Found</h1>', { status: 404 });
  if (answer === 'otherJson') return Response.json({ error: 'Not Found', code: 'not_found' }, { status: 404 });
  if (answer === 'elsewhere') return Response.json({ error: ELSEWHERE }, { status: 404 });
  return Response.json({ error: GONE.plain, code: 'runner_job_task_gone', tech: GONE.tech }, { status: 404 });
}

function world(t: TestContext, o: { quiet?: boolean } = {}) {
  const logged: string[] = [];
  t.mock.method(console, 'error', (...a: unknown[]) => { logged.push(a.join(' ')); });
  const home = tempDir('vibmngr-wrong-');
  writeFileSync(join(home, 'token'), `${TOKEN}\n`, { mode: 0o600 });
  const clock = { now: 1_000_000 };
  const server: Record<Call, Answer> = { hello: 'other', claim: 'other', heartbeat: 'ok' };
  const count: Record<Call, number> = { hello: 0, claim: 0, heartbeat: 0 };
  const net: typeof fetch = async (input) => {
    const path = String(input).split('/api/runner/')[1] as Call;
    if (!(path in count)) return Response.json({});
    count[path]++;
    clock.now += 60_000; // a minute passes with every request
    if (server[path] === 'away') throw new TypeError('fetch failed');
    return answerOf(server[path], path);
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: SIGNED_IN }).config, home, tokenFile: join(home, 'token'), adapter: fakeAdapter.kind,
    name: 'Test laptop', pollMs: 1, heartbeatMs: 600_000, fetch: net, adapters: registryOf([fakeAdapter]), now: () => clock.now,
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
  return { runner, server, count, logged, rounds };
}

test('ten rounds of another web service answering say it once, without the sign-in or the token', async (t) => {
  for (const answer of ['other', 'otherJson'] as const) {
    const w = world(t);
    w.server.hello = answer;
    w.runner.begin();
    await w.rounds({}, 10);
    await w.runner.stop();
    assert.deepEqual(w.logged, [WRONG]);
    assert.doesNotMatch(w.logged.join('\n'), new RegExp(`someone|s3cretPass|${TOKEN}`));
    t.mock.restoreAll();
  }
});

test('after a good answer, no answer or a refusal of VibMngr, a new 404 says it once more', async (t) => {
  for (const between of ['ok', 'away', 'gone'] as const) {
    const w = world(t);
    w.runner.begin();
    await w.rounds({});
    await w.rounds({ hello: between, claim: between }, 3, between === 'ok' ? 'claim' : 'hello');
    await w.rounds({ hello: 'other', claim: 'other' });
    await w.runner.stop();
    assert.deepEqual(w.logged.filter((line) => line === WRONG), [WRONG, WRONG], between);
    assert.ok(!w.logged.includes(RAW), between);
    t.mock.restoreAll();
  }
});

test('a claim that is answered by something else is said once, although each hello goes through', async (t) => {
  const w = world(t);
  w.server.hello = 'ok';
  w.runner.begin();
  await w.rounds({}, 10, 'claim');
  assert.deepEqual(w.logged, [WRONG]);
  await w.rounds({ claim: 'ok' }, 3, 'claim');
  await w.rounds({ claim: 'other' }, 3, 'claim');
  await w.runner.stop();
  assert.deepEqual(w.logged, [WRONG, WRONG]);
});

test("a 404 that carries VibMngr's own refusal prints what it prints today", async (t) => {
  for (const [answer, line] of [['gone', GONE.plain], ['elsewhere', ELSEWHERE]] as const) {
    const w = world(t);
    w.server.hello = answer;
    w.runner.begin();
    await w.rounds({});
    await w.runner.stop();
    assert.ok(w.logged.length >= 2);
    assert.deepEqual([...new Set(w.logged)], [line]);
    t.mock.restoreAll();
  }
});

test('the quiet setting prints nothing new', async (t) => {
  const w = world(t, { quiet: true });
  w.runner.begin();
  await w.rounds({});
  await w.runner.stop();
  assert.deepEqual([...new Set(w.logged)], [RAW]);
});

test('the new wording is there in both wordings', () => {
  assert.equal(WRONG, `Something answers at ${ADDRESS}, but it is not VibMngr. Check the address this computer was given.`);
  assert.equal(words('runner_wrong_address', { address: ADDRESS }).tech, `${ADDRESS} answered 404 to the runner's hello, so no VibMngr server is at this address or path`);
});
