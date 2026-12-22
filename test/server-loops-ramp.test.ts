// GET /api/loops says, on the card of a running loop that is still adding engineers, how many may work now and when the next is added.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { Auth } from '../server/auth.ts';
import { createApp } from '../server/app.ts';
import { openDb } from '../server/db.ts';
import { Hub } from '../server/stream.ts';
import { timeOfDay } from '../shared/time-of-day.ts';
import { joinMachine } from './helpers/engine.ts';
import { PASSWORD } from './helpers/server.ts';

const headers = { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http' };
const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const MIN = 60_000;

async function start(t: TestContext) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const auth = new Auth(db);
  auth.setPassword(PASSWORD);
  const app = createApp({ db, auth, hub: new Hub(), trustProxy: true, now: () => NOW });
  const login = await app.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, { method, headers: { ...headers, cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
    return await res.json() as any;
  };
  const machine = joinMachine(db).machine_id;
  db.prepare('UPDATE machines SET engineer_slots=4 WHERE id=?').run(machine);
  /** A project whose loop is in `state`, started `ago` minutes before now, with 4 engineers on `goal`. */
  const loop = async (name: string, o: { state: string; ago: number | null; goal?: string }) => {
    const made = await call('POST', '/api/projects', { name, repo_url: 'https://github.com/example/x.git', machine_id: machine });
    await call('POST', `/api/projects/${made.id}/finish`);
    db.prepare('INSERT OR IGNORE INTO loops (project_id) VALUES (?)').run(made.id);
    db.prepare('UPDATE loops SET state=?, engineers_max=4, goal=?, started_at=? WHERE project_id=?')
      .run(o.state, o.goal ?? 'steady', o.ago === null ? null : NOW - o.ago * MIN, made.id);
    return made.id as string;
  };
  const entry = async (id: string) => (await call('GET', '/api/loops')).loops.find((l: any) => l.project_id === id);
  return { loop, entry };
}

test('a running loop started 15 minutes ago with 4 engineers allows 2 and says when the next is added', async (t) => {
  const s = await start(t);
  const e = await s.entry(await s.loop('Young', { state: 'running', ago: 15 }));
  assert.equal(e.ramp.code, 'ramp_growing');
  const next = timeOfDay(NOW - 15 * MIN + 2 * 10 * MIN);
  assert.equal(e.ramp.plain, `For now 2 of 4 engineers may work. One more is added every 10 minutes; the next at ${next}.`);
  assert.match(e.ramp.tech, /2\/4 engineers/);
});

test('a loop started an hour ago, a stopped one and a full-speed one have no ramp', async (t) => {
  const s = await start(t);
  for (const [name, o] of [
    ['Old', { state: 'running', ago: 60 }],
    ['Stopped', { state: 'stopped', ago: 15 }],
    ['Fast', { state: 'running', ago: 15, goal: 'fast' }],
    ['Unstamped', { state: 'running', ago: null }],
  ] as const) {
    const e = await s.entry(await s.loop(name, o));
    assert.equal('ramp' in e, false, name);
  }
});
