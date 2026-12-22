// Undo of a loop's Start or Stop puts back the start time with the state (loops.started_at), so the gradual start of
// engineers reads the right moment: Undo of a first Start leaves no start time, Undo of a second Start gives back the
// first one, Undo of a Stop leaves it as it was, and a line recorded before the start time was part of Undo still
// undoes the state and leaves the start time alone. Through createApp with a test clock.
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
    return { status: res.status, json: await res.json() as any, change: res.headers.get('X-Change-Id') };
  };
  const machine = joinMachine(db).machine_id;
  const made = await call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/x.git', machine_id: machine });
  await call('POST', `/api/projects/${made.json.id}/finish`);
  const id = made.json.id as string;
  const startedAt = () => one<{ started_at: number | null }>(db, 'SELECT started_at FROM loops WHERE project_id=?', id).started_at;
  const state = () => one<{ state: string }>(db, 'SELECT state FROM loops WHERE project_id=?', id).state;
  const undo = (change: string | null) => call('POST', `/api/undo/${change}`);
  return { call, clk, id, startedAt, state, undo, db };
}

test('Undo of the first Start leaves a loop that was never started with no start time', async (t) => {
  const s = await start(t);
  s.clk.tick(60_000);
  const started = await s.call('POST', `/api/loops/${s.id}/start`);
  assert.equal(started.status, 200);
  assert.ok(started.change, 'Start leaves an undo line');
  assert.equal(s.startedAt(), s.clk.now);
  const back = await s.undo(started.change);
  assert.equal(back.status, 200);
  assert.notEqual(s.state(), 'running');
  assert.equal(s.startedAt(), null);
});

test('Undo of a second Start gives back the first start time', async (t) => {
  const s = await start(t);
  s.clk.tick(60_000);
  await s.call('POST', `/api/loops/${s.id}/start`);
  const t1 = s.startedAt();
  assert.equal(t1, s.clk.now);
  s.clk.tick(120_000);
  const stopped = await s.call('POST', `/api/loops/${s.id}/stop`);
  assert.equal(stopped.json.state, 'stopped');
  s.clk.tick(120_000);
  const again = await s.call('POST', `/api/loops/${s.id}/start`);
  const t2 = s.startedAt();
  assert.equal(t2, s.clk.now);
  assert.ok(t2! > t1!);
  const back = await s.undo(again.change);
  assert.equal(back.status, 200);
  assert.equal(s.state(), 'stopped');
  assert.equal(s.startedAt(), t1);
  // Undo of that Undo is a change too: it starts the loop again with the second start time.
  const redo = await s.undo(back.change);
  assert.equal(redo.status, 200);
  assert.equal(s.state(), 'running');
  assert.equal(s.startedAt(), t2);
});

test('Undo of a Stop leaves the start time as it was', async (t) => {
  const s = await start(t);
  s.clk.tick(60_000);
  await s.call('POST', `/api/loops/${s.id}/start`);
  const t1 = s.startedAt();
  s.clk.tick(300_000);
  const stopped = await s.call('POST', `/api/loops/${s.id}/stop`);
  assert.equal(stopped.json.state, 'stopped');
  assert.equal(s.startedAt(), t1);
  s.clk.tick(300_000);
  const back = await s.undo(stopped.change);
  assert.equal(back.status, 200);
  assert.equal(s.state(), 'running');
  assert.equal(s.startedAt(), t1);
});

test('a loops line recorded without the start time still undoes the state and leaves the start time alone', async (t) => {
  const s = await start(t);
  s.clk.tick(60_000);
  await s.call('POST', `/api/loops/${s.id}/start`);
  const t1 = s.startedAt();
  assert.equal(t1, s.clk.now);
  // The shape every loops line had before this change: the state and its reason, no started_at key.
  const after = one<Record<string, unknown>>(s.db, `SELECT state, state_reason_code, state_reason_tech, state_reason_plain,
    state_reason_plain_by FROM loops WHERE project_id=?`, s.id);
  assert.equal(after.state, 'running');
  const before = { state: 'stopped', state_reason_code: 'loop_stopped_owner', state_reason_tech: 'stopped by the owner',
    state_reason_plain: 'You stopped this loop.', state_reason_plain_by: 'template' };
  s.db.prepare("INSERT INTO changes (id, at, actor, via, table_name, row_id, before, after) VALUES ('old1', 1, 'owner', 'test', 'loops', ?, ?, ?)")
    .run(s.id, JSON.stringify(before), JSON.stringify(after));
  s.clk.tick(60_000);
  const back = await s.undo('old1');
  assert.equal(back.status, 200);
  const row = one<Record<string, unknown>>(s.db, `SELECT state, state_reason_code, state_reason_tech, state_reason_plain,
    state_reason_plain_by, started_at FROM loops WHERE project_id=?`, s.id);
  assert.deepEqual({ ...row }, { ...before, started_at: t1 });
  // The new line keeps the old shape both ways, so it can be undone again.
  const line = one<{ before: string; after: string }>(s.db, "SELECT before, after FROM changes WHERE id=(SELECT undone_by FROM changes WHERE id='old1')");
  assert.equal('started_at' in JSON.parse(line.before), false);
  assert.equal('started_at' in JSON.parse(line.after), false);
});
