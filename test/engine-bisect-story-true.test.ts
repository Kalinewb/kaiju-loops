// What a red main line's story promises stays true: it says when a further search starts, and that the search waits when
// the loop is stopped or the stage is no longer Maintained. Jobs are handed out by takeBisect and ended through the real
// finish and lease paths. The clock is fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { takeBisect } from '../server/engine/bisect-job.ts';
import { Outbox } from '../server/engine/context.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { finishWork } from '../server/engine/report.ts';
import { timeOfDay } from '../shared/time-of-day.ts';
import { words } from '../shared/words.ts';
import type { FinishRequest } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';

const MIN = 60_000;
const [GREEN, RED] = ['0', 'a'].map((ch) => ch.repeat(40)) as [string, string];

const NOT_RUN: FinishRequest = { result: { outcome: 'not_run', detail: 'The project\'s repository could not be reached, so nothing was looked at.' } };
const FLAKY: FinishRequest = { result: { outcome: 'done', culprit: null, revert_sha: null, suspects: [], outcomes: [{ code: 'flaky', tech: 'flaky' }] } };

const LOOKING = 'VibMngr is looking again for the change that broke the main line.';
const STOPPED = 'The main line is still red. VibMngr does not look for the change that broke it while the loop is stopped. It goes on when you start the loop.';
const STAGE = 'The main line is still red. VibMngr looks for the change that broke it only while the project is in the stage Maintained, so it is not looking now.';

const STOP = "UPDATE loops SET state='stopped'";
const START = "UPDATE loops SET state='running'";
const DEVELOP = "UPDATE projects SET stage='development' WHERE id='p1'";
const MAINTAIN = "UPDATE projects SET stage='maintained' WHERE id='p1'";

interface Line { project_id: string; kind: string; task_id: string | null; text_code: string; text_tech: string; text_plain: string; data: string }

/** A Maintained project on a running loop, red on RED, with the merged task N-2 as what broke it. */
function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { loop: true, projectStage: 'maintained' });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  s.db.prepare("UPDATE projects SET check_config=? WHERE id='p1'").run(JSON.stringify({ full: ['npm test'] }));
  addTask(s.db, 'N-2', 2, { stage: 'merged' });
  s.db.prepare("UPDATE tasks SET merged_at=?, merged_sha=? WHERE id='N-2'").run(T0 - 1000, RED);
  s.db.prepare("INSERT INTO batches (id, project_id, sha, from_sha, started_at, ended_at, result, failures) VALUES ('b1','p1',?,?,?,?,'red','[]')")
    .run(RED, GREEN, T0 - 500, T0 - 400);
  s.db.prepare("UPDATE projects SET red_since=? WHERE id='p1'").run(T0 - 400);
  let ob = new Outbox();
  const take = () => { ob = new Outbox(); return takeBisect(ctx, ob, { id: m.machine_id }); };
  const next = () => { const job = take(); assert.ok(job, 'a bisect job is made'); return job; };
  const finish = (id: string, req: FinishRequest) => assert.deepEqual(finishWork(ctx, m.machine_id, id, req), { ok: true, ignored: false });
  /** Takes the next job, which there must be, and ends it. */
  const attempt = (req: FinishRequest) => { const job = next(); finish(job.id, req); return job.id; };
  const run = (sql: string) => assert.ok(s.db.prepare(sql).run().changes, sql);
  const story = () => all<Line>(s.db, "SELECT project_id, kind, task_id, text_code, text_tech, text_plain, data FROM events WHERE text_code LIKE 'bisect%' OR text_code='flaky' ORDER BY rowid");
  const events = (code: string) => story().filter((e) => e.text_code === code);
  const codes = () => story().map((e) => e.text_code);
  const told = () => { const out: unknown[] = []; ob.flush((msg) => out.push(msg)); return out; };
  /** A search without an answer whose next time the story has promised. */
  const promised = () => { const ended = c.now; const id = attempt(NOT_RUN); c.tick(MIN); assert.equal(take(), null); assert.deepEqual(codes(), ['bisect_again']); return { id, ended }; };
  return { s, c, ctx, take, next, finish, attempt, run, events, codes, told, promised, machine: m.machine_id };
}

/** A line of the project's own story, of this search, that the end of no job is read from. */
function assertOwn(line: Line, data: Record<string, unknown>) {
  assert.equal(line.project_id, 'p1');
  assert.equal(line.kind, 'red');
  assert.equal(line.task_id, null);
  assert.deepEqual(JSON.parse(line.data), data);
  assert.ok(!('job_id' in JSON.parse(line.data)));
}

test('after the rest the job comes with one line saying so, and its end still writes its own', (t) => {
  const w = world(); t.after(w.s.close);
  w.promised();
  w.c.tick(29 * MIN);
  const job = w.next();
  assert.deepEqual(w.codes(), ['bisect_again', 'bisect_looking']);
  assert.deepEqual(w.told(), [{ topic: 'events', project: 'N' }], 'the open screens are told');
  const line = w.events('bisect_looking')[0]!;
  assert.equal(line.text_plain, LOOKING);
  assert.equal(line.text_tech, 'red main line: a further bisect job has started, number 2 of 3');
  assertOwn(line, { for_job: job.id });
  assert.equal(w.take(), null);
  w.finish(job.id, FLAKY);
  assert.deepEqual(w.codes(), ['bisect_again', 'bisect_looking', 'flaky']);
});

test('a search right after a failed or a lost one says so too, and the first search does not', (t) => {
  const failed = world(); t.after(failed.s.close);
  failed.attempt({ error: 'the runner broke' });
  assert.equal(failed.events('bisect_looking').length, 0);
  const second = failed.next();
  assert.equal(failed.events('bisect_looking').length, 1);
  assertOwn(failed.events('bisect_looking')[0]!, { for_job: second.id });

  const lost = world(); t.after(lost.s.close);
  lost.next();
  assert.deepEqual(lost.codes(), []);
  lost.c.tick(lost.ctx.leaseMs + 1);
  assert.equal(expireLeases(lost.ctx).length, 1);
  lost.next();
  assert.equal(lost.events('bisect_looking').length, 1);
});

for (const [name, sql, why, plain, tech] of [
  ['the loop is stopped', STOP, 'stopped', STOPPED, 'red main line: no bisect job is made while no loop that takes tasks is running'],
  ['the stage is In development', DEVELOP, 'stage', STAGE, 'red main line: no bisect job is made while the project\'s stage is not maintained'],
] as const) {
  test(`with a time promised, when ${name} one line says that the search waits`, (t) => {
    const w = world(); t.after(w.s.close);
    const { id } = w.promised();
    w.run(sql);
    assert.equal(w.take(), null);
    assert.deepEqual(w.codes(), ['bisect_again', 'bisect_waits']);
    assert.deepEqual(w.told(), [{ topic: 'events', project: 'N' }]);
    const line = w.events('bisect_waits')[0]!;
    assert.equal(line.text_plain, plain);
    assert.equal(line.text_plain, words('bisect_waits', { why }).plain);
    assert.equal(line.text_tech, tech);
    assertOwn(line, { after_job: id });
    for (let i = 0; i < 20; i++) { w.c.tick(MIN); assert.equal(w.take(), null); assert.deepEqual(w.told(), []); }
    w.c.tick(30 * MIN);
    assert.equal(w.take(), null);
    assert.deepEqual(w.codes(), ['bisect_again', 'bisect_waits']);
  });
}

test('with both, the stage is the reason, as starting the loop would not be enough', (t) => {
  const w = world(); t.after(w.s.close);
  w.promised();
  w.run(STOP); w.run(DEVELOP);
  assert.equal(w.take(), null);
  assert.equal(w.events('bisect_waits')[0]!.text_plain, STAGE);
});

test('nothing is written when no time was promised or the main line is green again', (t) => {
  const cases: [string, (w: ReturnType<typeof world>) => void][] = [
    ['no search yet', () => {}],
    ['no claim since the search ended', (w) => { w.attempt(NOT_RUN); }],
    ['the search was answered', (w) => { w.attempt(FLAKY); assert.equal(w.take(), null); }],
    ['a search is running after the promised one', (w) => { w.promised(); w.c.tick(29 * MIN); w.next(); }],
    ['green again', (w) => { w.promised(); w.run("UPDATE projects SET red_since=NULL WHERE id='p1'"); }],
    ['a newer red commit', (w) => {
      w.promised();
      w.run(`INSERT INTO batches (id, project_id, sha, from_sha, started_at, ended_at, result, failures) VALUES ('b2','p1','${'c'.repeat(40)}','${RED}',${T0 + 2 * MIN},${T0 + 3 * MIN},'red','[]')`);
    }],
  ];
  for (const [name, arrange] of cases) {
    const w = world(); t.after(w.s.close);
    arrange(w);
    const before = w.codes();
    w.run(STOP);
    assert.equal(w.take(), null, name);
    assert.deepEqual(w.codes(), before, name);
  }
});

for (const [name, stop, start] of [['loop', STOP, START], ['stage', DEVELOP, MAINTAIN]] as const) {
  test(`the ${name} back during the rest: the same time is promised once more, and the job comes then`, (t) => {
    const w = world(); t.after(w.s.close);
    const { id, ended } = w.promised();
    w.run(stop);
    assert.equal(w.take(), null);
    w.run(start);
    w.c.tick(MIN);
    assert.equal(w.take(), null);
    assert.deepEqual(w.codes(), ['bisect_again', 'bisect_waits', 'bisect_again']);
    assert.deepEqual(w.told(), [{ topic: 'events', project: 'N' }]);
    const [first, again] = w.events('bisect_again') as [Line, Line];
    assert.equal(again.text_plain, first.text_plain);
    assert.ok(again.text_plain.includes(timeOfDay(ended + 30 * MIN)));
    assertOwn(again, { after_job: id });
    for (let i = 0; i < 20; i++) { w.c.tick(MIN); assert.equal(w.take(), null); }
    assert.equal(w.events('bisect_again').length, 2);
    w.c.now = ended + 30 * MIN;
    w.next();
    assert.equal(w.events('bisect_looking').length, 1);
  });

  test(`the ${name} back after the rest: the job is made at once with its line`, (t) => {
    const w = world(); t.after(w.s.close);
    w.promised();
    w.run(stop);
    assert.equal(w.take(), null);
    w.c.tick(60 * MIN);
    w.run(start);
    w.next();
    assert.deepEqual(w.codes(), ['bisect_again', 'bisect_waits', 'bisect_looking']);
  });
}

test('another project\'s red main line gets no line of this one', (t) => {
  const w = world(); t.after(w.s.close);
  w.run(`INSERT INTO projects (id, key, name, machine_id, stage, created_at, red_since) VALUES ('p2','M','Other','${w.machine}','maintained',${T0},${T0})`);
  w.run(`INSERT INTO batches (id, project_id, sha, from_sha, started_at, ended_at, result, failures) VALUES ('q1','p2','${RED}','${GREEN}',${T0},${T0},'red','[]')`);
  w.promised();
  w.run(STOP);
  assert.equal(w.take(), null);
  assert.equal(w.events('bisect_waits').length, 1);
  assert.equal(w.events('bisect_waits')[0]!.project_id, 'p1');
});

test('the words read well without values', () => {
  assert.equal(words('bisect_looking').plain, LOOKING);
  assert.equal(words('bisect_looking').tech, 'red main line: a further bisect job has started');
  assert.equal(words('bisect_waits').plain, 'The main line is still red. The search for the change that broke it waits.');
  assert.equal(words('bisect_waits').tech, 'red main line: no bisect job is made for now');
});
