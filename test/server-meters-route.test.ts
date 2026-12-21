// GET /api/meters: the top bar's Week and 5-hour meters. Reads only.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/server.ts';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const HOUR = 3_600_000;

async function world(t: TestContext) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  for (const p of ['p1', 'p2']) s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES (?, 'claude-code', ?, 0)").run(p, p);
  const sample = (provider: string, window: 'week' | 'five_hour', pct: number, resets: number | null, at: number) =>
    s.db.prepare('INSERT INTO limit_samples (provider_id, "window", used_pct, resets_at, at) VALUES (?,?,?,?,?)').run(provider, window, pct, resets, at);
  const get = () => s.call('GET', '/api/meters');
  return { s, sample, get };
}

test('no samples: both meters are null', async (t) => {
  const { get } = await world(t);
  const r = await get();
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { week: null, fiveHour: null });
});

test('the newest sample of a provider wins over an older one, even when lower', async (t) => {
  const { sample, get } = await world(t);
  sample('p1', 'week', 80, NOW + HOUR, 100);
  sample('p1', 'week', 66, NOW + 2 * HOUR, 200);
  assert.deepEqual((await get()).json, { week: { usedPct: 66, resetsAt: NOW + 2 * HOUR }, fiveHour: null });
});

test('two samples at the same moment: the one written last wins', async (t) => {
  const { sample, get } = await world(t);
  sample('p1', 'week', 10, null, 100);
  sample('p1', 'week', 20, null, 100);
  assert.deepEqual((await get()).json.week, { usedPct: 20, resetsAt: null });
});

test('with two providers the higher figure wins', async (t) => {
  const { sample, get } = await world(t);
  sample('p1', 'five_hour', 42, NOW + HOUR, 100);
  sample('p2', 'five_hour', 55, NOW + 2 * HOUR, 100);
  assert.deepEqual((await get()).json.fiveHour, { usedPct: 55, resetsAt: NOW + 2 * HOUR });
});

test('an ended window is left out and an open one kept', async (t) => {
  const { sample, get } = await world(t);
  sample('p1', 'week', 90, NOW, 100); // ends exactly now: ended
  sample('p2', 'week', 30, NOW + HOUR, 100);
  assert.deepEqual((await get()).json.week, { usedPct: 30, resetsAt: NOW + HOUR });
  sample('p2', 'week', 31, NOW - 1, 200);
  assert.equal((await get()).json.week, null);
});

test('a sample with no known end is kept', async (t) => {
  const { sample, get } = await world(t);
  sample('p1', 'week', 12, null, 100);
  assert.deepEqual((await get()).json.week, { usedPct: 12, resetsAt: null });
});

test('the two windows are independent', async (t) => {
  const { sample, get } = await world(t);
  sample('p1', 'week', 66, NOW + HOUR, 100);
  sample('p1', 'five_hour', 42, NOW - HOUR, 100);
  assert.deepEqual((await get()).json, { week: { usedPct: 66, resetsAt: NOW + HOUR }, fiveHour: null });
});

test('the route writes nothing', async (t) => {
  const { s, sample, get } = await world(t);
  sample('p1', 'week', 66, NOW + HOUR, 100);
  const count = () => (s.db.prepare('SELECT (SELECT count(*) FROM limit_samples) + (SELECT count(*) FROM changes) AS n').get() as { n: number }).n;
  const before = count();
  await get();
  assert.equal(count(), before);
});

test('it needs a login, and a read token may call it', async (t) => {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  assert.equal((await s.call('GET', '/api/meters')).status, 401);
  await s.login();
  const token = await s.makeToken('read');
  const r = await s.withToken(token, 'GET', '/api/meters');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { week: null, fiveHour: null });
});
