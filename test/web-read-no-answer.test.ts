// A read that gets no answer ends after its own limit with a plain reason, so "Loading…" and "Reading again…" never
// stay for good. The clock stands still until a test ticks it, and each read is held back until the test answers it.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { byText, createElement, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { AccessTokens } = await import('../web/src/screens/account/AccessTokens.tsx');
const { ApiError, READ_LIMIT_MS, getUrl, mutations, req, rereadIfUnanswered } = await import('../web/src/lib/api.ts');
const { connection } = await import('../web/src/lib/connection.ts');
const { markStale } = await import('../web/src/lib/resource.ts');
const { POLL_MS } = await import('../web/src/lib/stream.ts');
const { setMe } = await import('../web/src/lib/me.ts');

const PLAIN = 'VibMngr did not answer in time. Check your connection, then try again.';
const TECH = 'no answer to the read within the time limit of 25 seconds';
const TOKEN = { id: 't1', name: 'Backup script', scope: 'read', created_at: 1, last_used: null };
const me = (mode: 'simple' | 'advanced') => ({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }) as const;

/** Lets promises and drawing run without moving the clock, which the tests move by hand. */
const flush = async () => { for (let i = 0; i < 20; i++) await act(async () => { await new Promise<void>((r) => setImmediate(r)); }); };

/** The access tokens of Account, with their first read on its way. */
async function screen(t: TestContext) {
  connection.report(true);
  let show = () => {};
  function Later() {
    const [on, set] = useState(false);
    show = () => set(true);
    return on ? createElement(AccessTokens) : null;
  }
  const m = await mount(t, () => createElement(Later));
  const answers: ((r: Response) => void)[] = [];
  m.net.on('GET /api/tokens', () => new Promise<Response>((r) => { answers.push(r); }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await act(async () => { setMe(me('simple')); show(); });
  await flush();
  const unfold = byText(m.box, 'button', 'Show access tokens');
  if (unfold) await press(unfold);
  await flush();
  const tick = async (ms: number) => { await act(async () => { t.mock.timers.tick(ms); }); await flush(); };
  const answer = async (r: Response = json(200, [TOKEN])) => { await act(async () => { answers.at(-1)!(r); }); await flush(); };
  const readInBackground = async () => { await act(async () => markStale()); await flush(); };
  const retry = () => byText(m.box, 'button', 'Try again');
  const has = (words: string) => m.view().includes(words);
  const failed = () => (m.box.all() as Node_[]).some((n) => n.attributes.role === 'alert');
  return { m, tick, answer, answers, readInBackground, retry, has, failed };
}

test('a first read says "Loading…" until the limit, then why, with "Try again"', async (t) => {
  const s = await screen(t);
  await s.tick(READ_LIMIT_MS - 1);
  assert.ok(s.has('Loading…'));
  assert.ok(!s.has(PLAIN));
  await s.tick(1);
  assert.ok(!s.has('Loading…'));
  assert.ok(s.has(PLAIN));
  assert.ok(!s.has(TECH));
  assert.ok(s.retry());
  assert.ok(connection.lost(), 'the server counts as not reached');
  await act(async () => setMe(me('advanced')));
  assert.ok(s.has(TECH));
});

test('"Try again" on a read that hangs again works again at the limit', async (t) => {
  const s = await screen(t);
  await s.tick(READ_LIMIT_MS);
  await press(s.retry());
  await flush();
  assert.ok(s.has('Reading again…'));
  assert.equal(s.retry()!.attributes['aria-disabled'], 'true');
  await s.tick(READ_LIMIT_MS);
  assert.ok(!s.has('Reading again…'));
  assert.equal(s.retry()!.attributes['aria-disabled'], undefined);
  assert.ok(s.has(PLAIN));
  await press(s.retry());
  await s.answer();
  await s.tick(100);
  assert.ok(s.has(TOKEN.name));
  assert.ok(!s.failed());
});

test('a later read that hangs keeps what was read before, with the reason', async (t) => {
  const s = await screen(t);
  await s.answer();
  await s.readInBackground();
  await s.tick(READ_LIMIT_MS);
  assert.ok(s.has(TOKEN.name));
  assert.ok(s.has(PLAIN));
  assert.ok(s.retry());
});

test('an answer just before the limit counts', async (t) => {
  const s = await screen(t);
  await s.tick(READ_LIMIT_MS - 1);
  await s.answer();
  await s.tick(READ_LIMIT_MS);
  assert.ok(s.has(TOKEN.name));
  assert.ok(!s.failed());
  assert.ok(!connection.lost());
});

test('an answer after the limit changes nothing', async (t) => {
  const s = await screen(t);
  await s.tick(READ_LIMIT_MS);
  const before = s.m.view();
  await s.answer();
  await s.tick(100);
  assert.equal(s.m.view(), before);
  assert.ok(connection.lost());
});

test('an answer whose text never ends is given up on too', async (t) => {
  const s = await screen(t);
  await s.answer(new Response(new ReadableStream({ start() {} }), { status: 200 }));
  await s.tick(READ_LIMIT_MS - 1);
  assert.ok(s.has('Loading…'));
  await s.tick(1);
  assert.ok(s.has(PLAIN));
  assert.ok(s.retry());
});

test('a hung read that a newer good one overtook shows no failure at its limit', async (t) => {
  const s = await screen(t);
  await s.answer();
  await s.readInBackground(); // hangs
  await s.tick(1000);
  await s.readInBackground();
  assert.equal(s.answers.length, 3);
  await s.answer();
  await s.tick(READ_LIMIT_MS);
  assert.ok(s.has(TOKEN.name));
  assert.ok(!s.failed());
});

test('a given-up read does not make the lists read again by itself', async (t) => {
  const s = await screen(t);
  const changes = mutations.n;
  let why: unknown;
  const read = getUrl('/api/tokens').catch((x: unknown) => { why = x; });
  await s.tick(READ_LIMIT_MS);
  await read;
  await s.tick(1000);
  assert.ok(why instanceof ApiError);
  assert.equal(why.status, 0);
  assert.equal((why.body as { code?: string }).code, 'read_no_answer');
  assert.equal(rereadIfUnanswered(why), false);
  assert.equal(mutations.n, changes);
  assert.equal(s.answers.length, 2, 'the screen read once and this test once');
});

test("a read that is a step of an action has the read's limit and the action's sentence", async (t) => {
  const s = await screen(t);
  let done = false;
  const read = assert.rejects(req('GET', '/tokens', undefined, 'action_no_answer').finally(() => { done = true; }),
    (x: unknown) => x instanceof ApiError && (x.body as { code?: string }).code === 'action_no_answer');
  await s.tick(READ_LIMIT_MS - 1);
  assert.ok(!done);
  await s.tick(1);
  await read;
});

test('the limit of a read is shorter than the wait between two reads while the live connection is down', () => {
  assert.ok(READ_LIMIT_MS < POLL_MS);
});
