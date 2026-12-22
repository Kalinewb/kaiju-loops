// A loop remembers when it was started (schema 8, loops.started_at): Start on a stopped loop writes the server's now, a second
// Start on the running loop leaves it alone, Stop keeps it and the next Start writes the newer time, and a loop never started
// has none. Through createApp with a test clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { Auth } from '../server/auth.ts';
import { createApp } from '../server/app.ts';
import { openDb } from '../server/db.ts';
import { Hub } from '../server/stream.ts';
import { clock, joinMachine, one } from './helpers/engine.ts';
import { PASSWORD } from './helpers/server.ts';

const headers = { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http' };

async function start(t: TestContext) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const auth = new Auth(db);
  auth.setPassword(PASSWORD);
  const clk = clock();
  const app = createApp({ db, auth, hub: new Hub(), trustProxy: true, now: () => clk.now });
  const login = await app.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, { method, headers: { ...headers, cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json() as any };
  };
  const machine = joinMachine(db).machine_id;
  const made = await call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/x.git', machine_id: machine });
  await call('POST', `/api/projects/${made.json.id}/finish`);
  const id = made.json.id as string;
  const startedAt = () => one<{ started_at: number | null }>(db, 'SELECT started_at FROM loops WHERE project_id=?', id).started_at;
  return { call, clk, id, startedAt, db };
}

test('a loop that was never started has no start time', async (t) => {
  const s = await start(t);
  // Set up and ready, but the owner has not pressed Start.
  assert.equal(s.startedAt(), null);
  // Stopping a loop that never ran changes nothing and does not invent a start time.
  await s.call('POST', `/api/loops/${s.id}/stop`);
  assert.equal(s.startedAt(), null);
});

test('Start on a stopped loop writes the server\'s now', async (t) => {
  const s = await start(t);
  s.clk.tick(60_000);
  const r = await s.call('POST', `/api/loops/${s.id}/start`);
  assert.equal(r.status, 200);
  assert.equal(r.json.state, 'running');
  assert.equal(s.startedAt(), s.clk.now);
});

test('a second Start on the running loop leaves the start time alone', async (t) => {
  const s = await start(t);
  await s.call('POST', `/api/loops/${s.id}/start`);
  const first = s.startedAt();
  assert.equal(first, s.clk.now);
  const lines = one<{ n: number }>(s.db, 'SELECT COUNT(*) AS n FROM changes').n;
  s.clk.tick(3_600_000);
  const again = await s.call('POST', `/api/loops/${s.id}/start`);
  assert.equal(again.status, 200);
  assert.equal(s.startedAt(), first);
  assert.equal(one<{ n: number }>(s.db, 'SELECT COUNT(*) AS n FROM changes').n, lines, 'no new undo line');
});

test('Stop keeps the start time and the next Start writes the newer one', async (t) => {
  const s = await start(t);
  await s.call('POST', `/api/loops/${s.id}/start`);
  const first = s.startedAt();
  s.clk.tick(120_000);
  const stopped = await s.call('POST', `/api/loops/${s.id}/stop`);
  assert.equal(stopped.json.state, 'stopped');
  assert.equal(s.startedAt(), first, 'Stop does not clear it');
  s.clk.tick(120_000);
  await s.call('POST', `/api/loops/${s.id}/start`);
  assert.equal(s.startedAt(), s.clk.now);
  assert.ok(s.startedAt()! > first!);
});
