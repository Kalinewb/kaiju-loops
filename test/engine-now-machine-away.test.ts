// A computer that stopped answering is why its work waits: Now's card, the task's detail and Ask say so, with its name and
// when it last answered, instead of "waiting to start". Worked out when read, so it is gone at the next heartbeat.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Auth } from '../server/auth.ts';
import { createApp } from '../server/app.ts';
import { openDb } from '../server/db.ts';
import { Hub } from '../server/stream.ts';
import { words } from '../shared/words.ts';
import { addTask, joinMachine, seedProject } from './helpers/engine.ts';
import { PASSWORD } from './helpers/server.ts';

const headers = { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http' };
const at = (day: number, h: number, m: number) => new Date(2026, 11, day, h, m).getTime();
const NOW = at(22, 15, 0);
const SEEN = at(22, 14, 20);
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
  const machine = (state: string, seen = SEEN) => db.prepare('UPDATE machines SET state=?, last_seen_at=? WHERE id=?').run(state, seen, laptop.machine_id);
  const heartbeat = async () => {
    const res = await app.request('/api/runner/heartbeat', { method: 'POST', headers: { ...headers, authorization: `Bearer ${laptop.token}` }, body: JSON.stringify({ running: [] }) });
    assert.equal(res.status, 200);
  };
  const phase = (task: string, stage: string, name: string, code: string) => {
    const w = words(code, code === 'waiting_tests' ? { ahead: 2 } : {});
    db.prepare('UPDATE tasks SET stage=? WHERE id=?').run(stage, task);
    db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_tech, cause_plain, started_at) VALUES (?,?,(SELECT project_id FROM tasks WHERE id=?),?,?,?,?,?)")
      .run(`ph-${task}`, task, task, name, code, w.tech, w.plain, SEEN);
  };
  const now = () => get('/api/now?since=0');
  /** The task's card, its detail and its group in Ask's "waiting". */
  const said = async (id: string) => ({
    card: (await now()).cards.find((c: any) => c.id === id)?.status,
    detail: (await get(`/api/tasks/${id}`)).status,
    ask: (await get('/api/ask?q=waiting&since=0')).groups.find((g: any) => g.tasks.some((x: any) => x.id === id))?.text,
  });
  return { db, get, now, said, machine, heartbeat, phase };
}

/** A second project on another computer, with one ready task. */
function beside(db: ReturnType<typeof openDb>, state: string) {
  const id = joinMachine(db, 'Desk').machine_id;
  db.prepare('UPDATE machines SET state=?, last_seen_at=?, engineer_slots=1 WHERE id=?').run(state, NOW, id);
  db.prepare("INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('p2','D','Desk work',?,0)").run(id);
  db.prepare("INSERT INTO loops (project_id, state, engineers_max) VALUES ('p2','running',1)").run();
  db.prepare("INSERT INTO tasks (id, project_id, seq, title, body, stage, stage_since, priority, kind, checks, files, created_at, updated_at) VALUES ('D-1','p2',1,'Desk task','','ready',?,'low','feature',?,'[]',0,0)").run(NOW, JSON.stringify([{ cmd: 'true', expect: 'exit0' }]));
}

const holds = (s: { plain: string; tech: string } | undefined, plain = PLAIN, tech = TECH) => {
  assert.ok(s?.plain.includes(plain), s?.plain);
  assert.ok(s?.tech.includes(tech), s?.tech);
};

test('a ready task says its computer is away on the card, in the detail and in Ask', async (t) => {
  const s = await start(t);
  s.machine('asleep');
  const got = await s.said('N-1');
  for (const x of [got.card, got.detail, got.ask]) holds(x);
  assert.equal(got.card.plain, got.detail.plain);
});

for (const [stage, name] of [['tests', 'waiting_tests'], ['review', 'waiting_review']]) {
  test(`a task that waits for its ${stage} says the same, also while the loop is stopping`, async (t) => {
    const s = await start(t);
    s.phase('N-1', stage, name, name);
    s.machine('asleep');
    for (const state of ['running', 'stopping']) {
      s.db.prepare('UPDATE loops SET state=?').run(state);
      const got = await s.said('N-1');
      for (const x of [got.card, got.detail, got.ask]) holds(x);
    }
    if (stage === 'tests') holds((await s.now()).figures.tests.cause);
  });
}

test('a task being shaped on that computer is in the same group of Ask', async (t) => {
  const s = await start(t);
  addTask(s.db, 'N-2', 2, { stage: 'triage' });
  s.phase('N-2', 'triage', 'waiting_start', 'waiting_triage');
  s.machine('asleep');
  const { groups } = await s.get('/api/ask?q=waiting&since=0');
  assert.equal(groups.length, 1);
  assert.equal(groups[0].count, 2);
  holds(groups[0].text);
});

test('the idle line says it, and only computers that answer count their engineers', async (t) => {
  const s = await start(t);
  s.phase('N-1', 'ready', 'waiting_slot', 'waiting_slot');
  assert.equal((await s.now()).figures.slot.count, 1);
  s.machine('asleep');
  const alone = (await s.now()).figures;
  holds(alone.idle);
  assert.equal(alone.engineers, 0);
  assert.equal(alone.slot.count, 0);
  beside(s.db, 'ready');
  assert.equal((await s.now()).figures.engineers, 1);
});

test('a ready task on a computer that answers is what the idle line speaks of', async (t) => {
  const s = await start(t);
  s.machine('asleep');
  beside(s.db, 'ready');
  const idle = (await s.now()).figures.idle;
  assert.equal(idle.plain, words('waiting_start').plain);
});

test('after a heartbeat everything says what it said before', async (t) => {
  const s = await start(t);
  s.machine('ready');
  const before = { said: await s.said('N-1'), figures: (await s.now()).figures };
  s.machine('asleep');
  holds((await s.said('N-1')).card);
  await s.heartbeat();
  assert.deepEqual({ said: await s.said('N-1'), figures: (await s.now()).figures }, before);
});

for (const [name, arrange, state] of [
  ['a stopped loop', "UPDATE loops SET state='stopped'", 'asleep'],
  ['a task the owner keeps', 'UPDATE tasks SET assignee_owner=1', 'asleep'],
  ["an 'offline' computer", null, 'offline'],
] as const) {
  test(`${name} gives the same texts as a ready computer`, async (t) => {
    const s = await start(t);
    if (arrange) s.db.exec(arrange);
    // Not the figure of engineers: a computer that is away has none to give, whatever its tasks say.
    const read = async () => { const { engineers, ...figures } = (await s.now()).figures; return { said: await s.said('N-1'), figures }; };
    s.machine('ready');
    const ready = await read();
    s.machine(state);
    assert.deepEqual(await read(), ready);
  });
}

test('a last answer on an earlier day names the weekday', async (t) => {
  const s = await start(t);
  s.machine('asleep', at(21, 14, 20));
  holds((await s.said('N-1')).card, 'since 14:20 on Monday.', 'machine asleep since 14:20 on Monday');
});

test('the words read well with nothing filled in', () => {
  const w = words('waiting_machine_away');
  assert.equal(w.plain, 'Waits for the computer, which has not answered. Work goes on when it is back.');
  assert.equal(w.tech, 'machine asleep');
});
