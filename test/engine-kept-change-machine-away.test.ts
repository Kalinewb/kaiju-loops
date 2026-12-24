// A finished change that waits for a computer that is away says so: one whose step rests before it runs again names no
// time that has passed, and a merge nobody has taken is not shown as moving. Worked out when read, so nothing is written.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Auth } from '../server/auth.ts';
import { createApp } from '../server/app.ts';
import { openDb } from '../server/db.ts';
import { Hub } from '../server/stream.ts';
import { words } from '../shared/words.ts';
import { joinMachine, seedProject } from './helpers/engine.ts';
import { PASSWORD } from './helpers/server.ts';

const headers = { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http' };
const at = (h: number, m: number) => new Date(2026, 11, 22, h, m).getTime();
const NOW = at(15, 0);
const SEEN = at(14, 20);
const PLAIN = 'Waits for the computer "Laptop", which has not answered since 14:20. Work goes on when it is back.';
const TECH = 'machine asleep since 14:20';

async function start(t: TestContext) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const auth = new Auth(db);
  auth.setPassword(PASSWORD);
  const app = createApp({ db, auth, hub: new Hub(), trustProxy: true, now: () => NOW });
  const login = await app.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const get = async (path: string) => await (await app.request(path, { headers: { ...headers, cookie } })).json() as any;
  const laptop = joinMachine(db);
  seedProject(db, laptop.machine_id);
  const machine = (state: string) => db.prepare('UPDATE machines SET state=?, last_seen_at=? WHERE id=?').run(state, SEEN, laptop.machine_id);
  const heartbeat = async () => {
    const res = await app.request('/api/runner/heartbeat', { method: 'POST', headers: { ...headers, authorization: `Bearer ${laptop.token}` }, body: JSON.stringify({ running: [] }) });
    assert.equal(res.status, 200);
  };
  /** Puts N-1, the only task, in `stage` with this open phase. */
  const phase = (stage: string, name: string, code: string | null, params: Record<string, string> = {}) => {
    const w = code ? words(code, params) : null;
    db.prepare("UPDATE tasks SET stage=? WHERE id='N-1'").run(stage);
    db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_tech, cause_plain, started_at) VALUES ('ph','N-1','p1',?,?,?,?,?)")
      .run(name, code, w?.tech ?? null, w?.plain ?? null, SEEN);
  };
  const merge = (state: 'queued' | 'leased') => db.prepare("INSERT INTO jobs (id, kind, task_id, project_id, machine_id, state, created_at) VALUES ('j1','merge','N-1','p1',?,?,?)")
    .run(laptop.machine_id, state, SEEN);
  /** The task's card, its detail and its group in Ask's "waiting", with Now's idle line. */
  const said = async () => {
    const now = await get('/api/now?since=0');
    const card = now.cards.find((c: any) => c.id === 'N-1');
    const detail = await get('/api/tasks/N-1');
    const groups = (await get('/api/ask?q=waiting&since=0')).groups;
    return {
      card: card.status, line: card.line, detail: detail.status, detailLine: detail.line, idle: now.figures.idle,
      ask: groups.find((g: any) => g.tasks.some((x: any) => x.id === 'N-1'))?.text, count: groups.reduce((n: number, g: any) => n + g.count, 0),
    };
  };
  const rows = () => ['tasks', 'phases', 'jobs', 'events'].map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  return { db, said, machine, heartbeat, phase, merge, rows };
}

/** The card, the detail and Ask name the computer and since when; the card waits, and Now's idle line says the same. */
function away(got: Awaited<ReturnType<Awaited<ReturnType<typeof start>>['said']>>) {
  for (const x of [got.card, got.detail, got.ask, got.idle]) {
    assert.ok(x?.plain.includes(PLAIN), x?.plain);
    assert.ok(x?.tech.includes(TECH), x?.tech);
    assert.ok(!x.plain.includes('14:05') && !x.tech.includes('14:05'), `${x.plain} · ${x.tech}`);
  }
  assert.equal(got.card.plain, got.detail.plain);
  assert.equal(got.line, 'waiting');
  assert.equal(got.detailLine, 'waiting');
  assert.equal(got.count, 1);
}

for (const [stage, step] of [['tests', 'tests'], ['review', 'review'], ['merging', 'merge']]) {
  test(`a kept change whose ${step} rests says its computer is away and names no time for another run`, async (t) => {
    const s = await start(t);
    s.phase(stage, 'waiting_start', 'waiting_retry_kept', { step, until: '14:05' });
    s.machine('ready');
    const before = await s.said();
    assert.ok(before.card.plain.includes('14:05'), before.card.plain);
    s.machine('asleep');
    const rows = s.rows();
    for (const state of ['running', 'stopping']) {
      s.db.prepare('UPDATE loops SET state=?').run(state);
      away(await s.said());
    }
    assert.deepEqual(s.rows(), rows);
    s.db.prepare("UPDATE loops SET state='running'").run();
    await s.heartbeat();
    assert.deepEqual(await s.said(), before);
  });
}

test('a queued merge without a cause waits for its computer instead of moving', async (t) => {
  const s = await start(t);
  s.phase('merging', 'merging', null);
  s.merge('queued');
  s.machine('ready');
  const before = await s.said();
  assert.equal(before.line, 'moving');
  assert.equal(before.count, 0);
  s.machine('asleep');
  const rows = s.rows();
  for (const state of ['running', 'stopping']) {
    s.db.prepare('UPDATE loops SET state=?').run(state);
    away(await s.said());
  }
  assert.deepEqual(s.rows(), rows);
  s.db.prepare("UPDATE loops SET state='running'").run();
  await s.heartbeat();
  assert.deepEqual(await s.said(), before);
});

test('a merge that was taken is under way and keeps its words', async (t) => {
  const s = await start(t);
  s.phase('merging', 'merging', null);
  s.merge('leased');
  s.machine('ready');
  const { idle: _ready, ...before } = await s.said();
  s.machine('asleep');
  const { idle: _asleep, ...after } = await s.said();
  assert.deepEqual(after, before);
  assert.equal(after.line, 'moving');
  assert.equal(after.count, 0);
});

for (const [name, arrange, state] of [
  ['a stopped loop', "UPDATE loops SET state='stopped'", 'asleep'],
  ['a task the owner keeps', 'UPDATE tasks SET assignee_owner=1', 'asleep'],
  ["an 'offline' computer", null, 'offline'],
] as const) {
  test(`with ${name}, a queued merge says what it says on a computer that answers`, async (t) => {
    const s = await start(t);
    s.phase('merging', 'merging', null);
    s.merge('queued');
    if (arrange) s.db.exec(arrange);
    s.machine('ready');
    const ready = await s.said();
    s.machine(state);
    assert.deepEqual(await s.said(), ready);
  });
}
