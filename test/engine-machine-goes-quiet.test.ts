// A machine that stops sending heartbeats is shown as asleep even when it holds no job, its next heartbeat makes it
// ready again, and a running loop on it says its computer has not answered.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { Auth } from '../server/auth.ts';
import { createApp } from '../server/app.ts';
import { openDb } from '../server/db.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { heartbeat } from '../server/engine/machines.ts';
import { Hub } from '../server/stream.ts';
import { timeOfDay } from '../shared/time-of-day.ts';
import { words } from '../shared/words.ts';
import { clock, joinMachine, makeCtx, one, T0 } from './helpers/engine.ts';
import { PASSWORD } from './helpers/server.ts';

const headers = { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http' };

function world(t: TestContext) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const c = clock();
  const ctx = makeCtx(db, c);
  const machine = joinMachine(db).machine_id;
  const beat = (id = machine) => heartbeat(db, id, [], c.now, ctx.leaseMs);
  const state = (id = machine) => one<{ state: string }>(db, 'SELECT state FROM machines WHERE id=?', id).state;
  const published = () => ctx.seen.filter((m) => m.topic === 'machines').length;
  return { db, c, ctx, machine, beat, state, published };
}

test('an idle machine is asleep once it has been quiet for longer than a lease, and the screens are told once', (t) => {
  const w = world(t);
  w.beat();
  w.c.tick(119_000);
  assert.deepEqual(expireLeases(w.ctx), []);
  assert.equal(w.state(), 'ready');
  assert.equal(w.published(), 0);
  w.c.tick(2000);
  assert.deepEqual(expireLeases(w.ctx), [], 'no job was lost');
  assert.equal(w.state(), 'asleep');
  assert.equal(w.published(), 1);
  w.c.tick(15_000);
  expireLeases(w.ctx);
  assert.equal(w.published(), 1, 'nothing changed, so nothing is published again');
});

test('the next heartbeat makes an asleep machine ready again', (t) => {
  const w = world(t);
  w.beat();
  w.c.tick(121_000);
  expireLeases(w.ctx);
  assert.equal(w.state(), 'asleep');
  w.beat();
  assert.equal(w.state(), 'ready');
});

test('a machine that never said hello stays offline', (t) => {
  const w = world(t);
  w.c.tick(600_000);
  expireLeases(w.ctx);
  assert.equal(w.state(), 'offline');
});

test('a sample machine stands still', (t) => {
  const w = world(t);
  w.db.prepare("INSERT INTO machines (id, name, state, last_seen_at) VALUES ('sample-machine', 'Sample machine', 'ready', ?)").run(T0);
  w.c.tick(600_000);
  expireLeases(w.ctx);
  assert.equal(w.state('sample-machine'), 'ready');
});

async function served(t: TestContext) {
  const w = world(t);
  const auth = new Auth(w.db);
  auth.setPassword(PASSWORD);
  const app = createApp({ db: w.db, auth, hub: new Hub(), trustProxy: true, now: () => w.c.now });
  const login = await app.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, { method, headers: { ...headers, cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
    return await res.json() as any;
  };
  w.db.prepare('UPDATE machines SET engineer_slots=3 WHERE id=?').run(w.machine);
  const made = await call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/x.git', machine_id: w.machine });
  await call('POST', `/api/projects/${made.id}/finish`);
  w.db.prepare('INSERT OR IGNORE INTO loops (project_id) VALUES (?)').run(made.id);
  w.db.prepare("UPDATE loops SET engineers_max=3, goal='steady' WHERE project_id=?").run(made.id);
  const entry = async () => (await call('GET', '/api/loops')).loops.find((l: any) => l.project_id === made.id);
  return { ...w, id: made.id as string, call, entry };
}

test('a running loop on an asleep machine says its computer has not answered, until it answers again', async (t) => {
  const s = await served(t);
  s.beat();
  const heard = s.c.now;
  await s.call('POST', `/api/loops/${s.id}/start`);
  assert.ok((await s.entry()).ramp, 'a loop just started is still ramping up, so there is a ramp line to leave out');
  s.c.tick(121_000);
  expireLeases(s.ctx);
  const away = await s.entry();
  assert.equal(away.reason.code, 'loop_machine_away');
  assert.equal(away.reason.plain, `Running, but its computer "Laptop" has not answered since ${timeOfDay(heard)}. Work goes on when it is back.`);
  assert.equal(away.reason.tech, `running · machine asleep since ${timeOfDay(heard)}`);
  assert.equal('ramp' in away, false);
  s.beat();
  const back = await s.entry();
  assert.equal(back.reason.code, 'loop_running');
  assert.equal(back.reason.plain, 'Running with up to 3 engineers.');
  assert.ok(back.ramp);
});

test('a machine last heard on an earlier day is named with the weekday', async (t) => {
  const s = await served(t);
  s.beat();
  const heard = s.c.now;
  await s.call('POST', `/api/loops/${s.id}/start`);
  s.c.tick(2 * 86_400_000);
  expireLeases(s.ctx);
  const day = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][new Date(heard).getDay()];
  assert.match((await s.entry()).reason.plain, new RegExp(`since ${timeOfDay(heard)} on ${day}\\.`));
});

test('a stopped loop on an asleep machine keeps its own reason', async (t) => {
  const s = await served(t);
  s.beat();
  await s.call('POST', `/api/loops/${s.id}/start`);
  await s.call('POST', `/api/loops/${s.id}/stop`);
  s.c.tick(121_000);
  expireLeases(s.ctx);
  assert.equal(s.state(), 'asleep');
  assert.equal((await s.entry()).reason.code, 'loop_stopped_owner');
});

test('the words read well with nothing to name', () => {
  assert.equal(words('loop_machine_away').plain, 'Running, but its computer has not answered. Work goes on when it is back.');
  assert.equal(words('loop_machine_away').tech, 'running · machine asleep');
});
