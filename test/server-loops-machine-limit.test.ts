// A running loop's card says how many engineers may work, never more than its machine takes at once.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { Auth } from '../server/auth.ts';
import { createApp } from '../server/app.ts';
import { openDb } from '../server/db.ts';
import { Hub } from '../server/stream.ts';
import { words } from '../shared/words.ts';
import { joinMachine, one } from './helpers/engine.ts';
import { PASSWORD } from './helpers/server.ts';

const headers = { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http' };
const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const MIN = 60_000;
const ONE = 'Running with up to 1 engineer, the most its machine takes at once.';

async function start(t: TestContext, slots: number) {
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
  const takes = (n: number) => db.prepare('UPDATE machines SET engineer_slots=? WHERE id=?').run(n, machine);
  takes(slots);
  const made = await call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/x.git', machine_id: machine });
  await call('POST', `/api/projects/${made.id}/finish`);
  db.prepare('INSERT OR IGNORE INTO loops (project_id) VALUES (?)').run(made.id);
  const id = made.id as string;
  const engineers = (max: number) => db.prepare('UPDATE loops SET engineers_max=?, goal=? WHERE project_id=?').run(max, 'steady', id);
  /** The loop as running since `ago` minutes before now. */
  const running = (ago: number) => db.prepare("UPDATE loops SET state='running', started_at=? WHERE project_id=?").run(NOW - ago * MIN, id);
  const entry = async () => (await call('GET', '/api/loops')).loops.find((l: any) => l.project_id === id);
  return { db, call, id, takes, engineers, running, entry };
}

test('a machine with 1 slot limits the words and leaves no ramp, right after Start too', async (t) => {
  const s = await start(t, 1);
  s.engineers(3);
  const started = await s.call('POST', `/api/loops/${s.id}/start`);
  for (const e of [started, await s.entry()]) {
    assert.equal(e.reason.plain, ONE);
    assert.equal(e.reason.tech, "running · up to 1 engineer · the machine's engineer slots are the limit");
    assert.equal(e.engineers_max, 3);
    assert.equal('ramp' in e, false);
  }
  assert.equal(one<{ p: string }>(s.db, 'SELECT state_reason_plain AS p FROM loops WHERE project_id=?', s.id).p, ONE);
});

test('the ramp counts up to what the machine takes', async (t) => {
  const s = await start(t, 3);
  s.engineers(4);
  s.running(15);
  const e = await s.entry();
  assert.match(e.ramp.plain, /^For now 2 of 3 engineers may work\./);
});

test('a running loop with the old stored text is answered with the new words', async (t) => {
  const s = await start(t, 4);
  s.engineers(3);
  s.running(60);
  s.db.prepare("UPDATE loops SET state_reason_code='loop_running', state_reason_tech='running · 3 engineers', state_reason_plain='Running: 3 engineers are at work.' WHERE project_id=?").run(s.id);
  const e = await s.entry();
  assert.equal(e.reason.plain, 'Running with up to 3 engineers.');
  assert.equal(e.reason.tech, 'running · up to 3 engineers');
});

test("changing the machine's slots changes the next answer without a new Start", async (t) => {
  const s = await start(t, 1);
  s.engineers(3);
  await s.call('POST', `/api/loops/${s.id}/start`);
  s.takes(2);
  assert.equal((await s.entry()).reason.plain, 'Running with up to 2 engineers, the most its machine takes at once.');
  s.takes(5);
  assert.equal((await s.entry()).reason.plain, 'Running with up to 3 engineers.');
  s.takes(0);
  const none = await s.entry();
  assert.equal(none.reason.plain, 'Running, but its machine is set to take no engineers.');
  assert.equal('ramp' in none, false);
});

test('the words for a running loop', () => {
  assert.equal(words('loop_running', { engineers: 2 }).plain, 'Running: 2 engineers are at work.');
  assert.equal(words('loop_running', { max: 1 }).plain, 'Running with up to 1 engineer.');
  assert.equal(words('loop_running', { max: 0, slots: 0 }).plain, 'Running, but its machine is set to take no engineers.');
  assert.equal(words('loop_running', { max: 0 }).plain, 'Running, but this loop has no engineers.');
  assert.equal(words('loop_running').plain, 'Running.');
  assert.equal(words('loop_running').tech, 'running');
});
