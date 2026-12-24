// Now's idle line when all started work is held up: by a usage limit, the pace, the reserve or a rest, it says that
// reason in the words of the task's card. Worked out when read.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setPhase } from '../server/engine/apply.ts';
import type { Words } from '../shared/api.ts';
import type { Cause } from '../shared/flow.ts';
import type { NowAnswer } from '../shared/now.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const HELD: [Cause, string][] = [
  [{ code: 'waiting_limit', params: { window: 'week', until: '18:00' } }, '18:00'],
  [{ code: 'waiting_pace', params: { used: 40, share: 30, next: '19:00' } }, '19:00'],
  [{ code: 'waiting_reserve', params: { reserve: 20, job: 'maintain', next: '20:00' } }, '20:00'],
  [{ code: 'waiting_retry', params: { until: '21:00' } }, '21:00'],
  [{ code: 'waiting_retry_kept', params: { step: 'review', until: '22:00' } }, '22:00'],
];
const LIMIT = HELD[0]![0], PACE = HELD[1]![0], RESERVE = HELD[2]![0];

/** A running loop on one computer and no ready task. */
async function world(t: TestContext) {
  const c = clock();
  const s = setup({ app: { now: () => c.now } }); t.after(s.close);
  const { machine_id: machine } = joinMachine(s.db);
  seedProject(s.db, machine);
  s.db.prepare("UPDATE projects SET setup_state='ready'").run();
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  await s.login();
  let seq = 0;
  const task = (stage: string, project = 'p1') => {
    const id = `N-${++seq}`;
    addTask(s.db, id, seq, { files: [`f${seq}`] });
    s.db.prepare('UPDATE tasks SET project_id=?, stage=? WHERE id=?').run(project, stage, id);
    return id;
  };
  /** A started task with a recorded wait that began at `since`. */
  const waits = (cause: Cause, since = T0, stage = 'review', project = 'p1') => {
    const id = task(stage, project);
    // As the engine records them: only a usage limit has a phase of its own.
    const phase = cause.code === 'waiting_limit' || cause.code === 'waiting_tests' || cause.code === 'waiting_red' ? cause.code : 'waiting_start';
    setPhase(s.db, { id, project_id: project }, { phase, cause }, since);
    return id;
  };
  /** A second project with a running loop on a computer of its own. */
  const second = () => {
    const other = joinMachine(s.db, 'Desktop').machine_id;
    s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at, setup_state) VALUES ('p2','M','Mill',?,'development',?,'ready')").run(other, T0);
    s.db.prepare("INSERT INTO loops (project_id, state, max_attempts, engineers_max) VALUES ('p2','running',3,2)").run();
    return other;
  };
  const asleep = (id: string) => s.db.prepare("UPDATE machines SET state='asleep', last_seen_at=? WHERE id=?").run(T0, id);
  return { s, c, machine, task, waits, second, asleep };
}
type World = Awaited<ReturnType<typeof world>>;

async function idle(w: World, project?: string): Promise<Words> {
  const res = await w.s.call('GET', `/api/now?since=0${project ? `&project=${project}` : ''}`);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return (res.json as NowAnswer).figures.idle;
}

const both = ({ tech, plain }: Words) => ({ tech, plain });
const said = (cause: Cause) => both(words(cause.code, cause.params));
const nothing = both(words('idle_nothing_ready'));

for (const [cause, time] of HELD) {
  test(`one review held by ${cause.code} gives that reason, as its card does`, async (t) => {
    const w = await world(t);
    const id = w.waits(cause);
    const line = await idle(w);
    assert.deepEqual(line, said(cause));
    assert.ok(line.plain.includes(time), line.plain);
    const res = await w.s.call('GET', `/api/tasks/${id}`);
    const status = (res.json as { status: Words }).status;
    assert.ok(status.plain.startsWith(line.plain), status.plain);
    assert.ok(status.tech.startsWith(line.tech), status.tech);
  });
}

test('of two held ones the longest wait is said, and one whose computer answers goes first', async (t) => {
  const w = await world(t);
  w.waits(LIMIT, T0 + 2000);
  w.waits(PACE, T0 + 1000);
  assert.deepEqual(await idle(w), said(PACE));

  const other = w.second();
  w.waits(RESERVE, T0, 'review', 'p2');
  assert.deepEqual(await idle(w), said(RESERVE));
  w.asleep(other);
  assert.deepEqual(await idle(w), said(PACE));
});

test('beside started work that moves the line is as before; beside another wait the longest is said', async (t) => {
  const cases: [string, (w: World) => void, Words][] = [
    ['moving', (w) => { w.task('merging'); }, words('idle_nothing_ready')],
    ['building', (w) => { w.task('building'); }, words('loop_running', { engineers: 1 })],
    ['turn for the tests', (w) => { w.waits({ code: 'waiting_tests', params: {} }, T0, 'tests'); }, words(LIMIT.code, LIMIT.params)],
    ['red main line', (w) => { w.waits({ code: 'waiting_red', params: {} }, T0, 'merging'); }, words(LIMIT.code, LIMIT.params)],
  ];
  for (const [label, arrange, expected] of cases) {
    const w = await world(t);
    w.waits(LIMIT);
    arrange(w);
    assert.deepEqual(await idle(w), both(expected), label);
  }
});

test('a ready task goes first, a stopping loop adds what holds its work, and a stopped one says what it said', async (t) => {
  const w = await world(t);
  w.waits(LIMIT);
  w.task('ready');
  assert.deepEqual(await idle(w), both(words('waiting_start')));
  w.s.db.prepare("UPDATE loops SET state='stopping'").run();
  const stopping = words('loop_stopping'), limit = words(LIMIT.code, LIMIT.params);
  assert.deepEqual(await idle(w), { tech: `${stopping.tech} · ${limit.tech}`, plain: `${stopping.plain} ${limit.plain}` });
  w.s.db.prepare("UPDATE loops SET state='stopped'").run();
  assert.deepEqual(await idle(w), both(words('idle_no_loop')));
});

test('a started task the owner keeps does not count', async (t) => {
  const w = await world(t);
  const id = w.waits(LIMIT);
  w.s.db.prepare('UPDATE tasks SET assignee_owner=1 WHERE id=?').run(id);
  assert.deepEqual(await idle(w), nothing);
  w.waits(PACE, T0 + 1000);
  assert.deepEqual(await idle(w), said(PACE));
});

test("it goes before a held task that waits for the owner's answer", async (t) => {
  const w = await world(t);
  const id = w.task('held');
  w.s.db.prepare("INSERT INTO questions (id, kind, task_id, project_id, choices, state, created_at) VALUES ('q1','question',?,'p1',?,'open',?)")
    .run(id, JSON.stringify([{ label: 'Try again', action: 'retry', primary: true }]), T0);
  assert.deepEqual(await idle(w), both(words('idle_needs_you', { n: 1 })));
  w.waits(LIMIT);
  assert.deepEqual(await idle(w), said(LIMIT));
});

test('with a project chosen only its own work counts', async (t) => {
  const w = await world(t);
  w.second();
  w.waits(LIMIT);
  w.task('merging', 'p2');
  assert.deepEqual(await idle(w), nothing);
  assert.deepEqual(await idle(w, 'p1'), said(LIMIT));
  assert.deepEqual(await idle(w, 'p2'), nothing);
});

test('reading writes nothing', async (t) => {
  const w = await world(t);
  w.waits(LIMIT);
  const written = () => ['tasks', 'phases', 'events', 'jobs', 'changes'].map((table) => all(w.s.db, `SELECT * FROM ${table} ORDER BY rowid`));
  const before = written();
  await idle(w);
  assert.deepEqual(written(), before);
});
