// A search whose revert may or may not have arrived ('revert_unknown') is still looked for after the main line has turned
// green, or has gone red on another commit: a job that only looks, within the same limits as any search. Jobs are handed
// out by takeBisect and ended through the real finish path; runs of the whole suite go through the real batch path. The
// clock is fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyBatchResult, startBatch } from '../server/engine/batch.ts';
import { takeBisect } from '../server/engine/bisect-job.ts';
import { bisectMoves } from '../server/engine/bisect-moves.ts';
import { Outbox } from '../server/engine/context.ts';
import { finishWork } from '../server/engine/report.ts';
import type { BisectPayload, FinishRequest } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const [GREEN, RED, REVERT, NEXT, LATER] = ['0', 'a', 'b', 'c', 'd'].map((ch) => ch.repeat(40)) as [string, string, string, string, string];
const FAILED = { cmd: 'npm test', exit: 1, output_tail: 'one test failed' };

const NOT_RUN: FinishRequest = { result: { outcome: 'not_run', detail: 'The job was stopped before it began.' } };
const ran = (codes: string[], o: { culprit?: string; revert_sha?: string; failed?: typeof FAILED } = {}): FinishRequest => ({ result: {
  outcome: 'done', culprit: o.culprit ?? null, revert_sha: o.revert_sha ?? null, suspects: [], outcomes: codes.map((code) => ({ code, tech: code })),
  ...(o.failed ? { failed: o.failed } : {}),
} });
/** The first search: it found N-2, pushed the revert and could not look at the main line. */
const UNKNOWN = ran(['culprit_found', 'revert_unknown'], { culprit: 'N-2', failed: FAILED });
/** The endings of a job that only looks. None has a failed command. */
const LOOK_FOUND = ran(['culprit_found', 'reverted'], { culprit: 'N-2', revert_sha: REVERT });
const LOOK_GONE = ran(['culprit_found', 'push_failed'], { culprit: 'N-2' });
const LOOK_UNKNOWN = ran(['culprit_found', 'revert_unknown'], { culprit: 'N-2' });

/** A Maintained project on a running loop, red on RED, with the merged task N-2 as what broke it. */
function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { loop: true, projectStage: 'maintained' });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  s.db.prepare("UPDATE projects SET check_config=? WHERE id='p1'").run(JSON.stringify({ full: ['npm test'] }));
  addTask(s.db, 'N-2', 2, { stage: 'merged' });
  s.db.prepare("UPDATE tasks SET merged_at=?, merged_sha=? WHERE id='N-2'").run(T0 - 1000, RED);
  s.db.prepare("INSERT INTO batches (id, project_id, sha, from_sha, started_at, ended_at, result, failures) VALUES ('b1','p1',?,?,?,?,'red','[]')").run(RED, GREEN, T0 - 500, T0 - 400);
  s.db.prepare("UPDATE projects SET red_since=? WHERE id='p1'").run(T0 - 400);
  const take = () => takeBisect(ctx, new Outbox(), { id: m.machine_id });
  const finish = (id: string, req: FinishRequest) => assert.deepEqual(finishWork(ctx, m.machine_id, id, req), { ok: true, ignored: false });
  /** Takes the next job, which there must be, and ends it. */
  const attempt = (req: FinishRequest) => { const job = take(); assert.ok(job, 'a bisect job is made'); finish(job.id, req); return job.id; };
  /** A whole run of the suite on `sha`, green or red. */
  const run = (sha: string, result: 'green' | 'red') => {
    c.tick(1000);
    const id = startBatch(s.db, 'p1', sha, c.now)!;
    c.tick(1000);
    applyBatchResult(s.db, id, result === 'green' ? { result } : { result, failures: [{ cmd: 'npm test', exit: 1 }] }, c.now);
  };
  const task = () => one<{ stage: string; merged_at: number | null; merged_sha: string | null }>(s.db, "SELECT stage, merged_at, merged_sha FROM tasks WHERE id='N-2'")!;
  const jobs = () => all<{ id: string }>(s.db, "SELECT id FROM jobs WHERE kind='bisect'").length;
  const lines = () => all(s.db, "SELECT 1 FROM events WHERE text_code IN ('bisect_again','bisect_looking')").length;
  /** Takes the next job, which there must be, and checks that it only looks for N-2's revert of RED. */
  const takeLook = () => {
    const job = take();
    assert.ok(job, 'a job that only looks is made');
    const p = JSON.parse(job.payload) as BisectPayload;
    assert.equal(p.only_look, 'N-2');
    assert.equal(p.red, RED);
    assert.equal(p.green, null);
    assert.deepEqual(p.merged, []);
    assert.deepEqual(p.checks, []);
    assert.equal(p.install, undefined);
    assert.equal(p.project.key, 'N');
    return job.id;
  };
  return { s, c, take, takeLook, finish, attempt, run, task, jobs, lines };
}

/** After the first search ended as not known, the main line turned green. */
function leftOpen(t: { after(fn: () => void): void }) {
  const w = world(); t.after(w.s.close);
  w.attempt(UNKNOWN);
  w.run(NEXT, 'green');
  return w;
}

test('after revert_unknown and a green run, one job that only looks comes at 30 minutes and not before', (t) => {
  const w = world(); t.after(w.s.close);
  w.attempt(UNKNOWN);
  const ended = w.c.now;
  w.run(NEXT, 'green');
  assert.equal(w.take(), null, 'none at once');
  w.c.tick(ended + 30 * MIN - w.c.now - 1);
  assert.equal(w.take(), null);
  assert.equal(w.jobs(), 1);
  w.c.tick(1);
  w.takeLook();
  assert.equal(w.take(), null, 'one at a time');
  assert.equal(w.jobs(), 2);
});

test('a revert the look finds puts the task to ready, with what failed in the first search', (t) => {
  const w = leftOpen(t);
  w.c.tick(30 * MIN);
  const id = w.takeLook();
  w.finish(id, LOOK_FOUND);
  assert.deepEqual({ ...w.task() }, { stage: 'ready', merged_at: null, merged_sha: null });
  const event = one<{ data: string }>(w.s.db, "SELECT data FROM events WHERE task_id='N-2' AND kind='reverted'")!;
  const data = JSON.parse(event.data) as { failure: string; revert_sha: string; merged_sha: string };
  assert.match(data.failure, /npm test/);
  assert.match(data.failure, /one test failed/);
  assert.equal(data.revert_sha, REVERT);
  assert.equal(data.merged_sha, RED);
  assert.equal(one<{ revert_sha: string }>(w.s.db, "SELECT revert_sha FROM batches WHERE id='b1'")!.revert_sha, REVERT);
  w.c.tick(DAY);
  assert.equal(w.take(), null);
  assert.equal(w.jobs(), 2);
});

test('a revert found by a look sits in the main line\'s moves where it was pushed, before a task merged since', (t) => {
  const w = world(); t.after(w.s.close);
  w.attempt(UNKNOWN);
  const pushed = w.c.now;
  /** A task merges as `sha`, a second from now. */
  const merge = (seq: number, sha: string) => {
    w.c.tick(1000);
    addTask(w.s.db, `N-${seq}`, seq, { stage: 'merged' });
    w.s.db.prepare('UPDATE tasks SET merged_at=?, merged_sha=? WHERE id=?').run(w.c.now, sha, `N-${seq}`);
  };
  merge(3, NEXT);
  w.run(NEXT, 'green');
  w.c.tick(30 * MIN);
  const look = w.takeLook();
  w.finish(look, LOOK_FOUND);
  const found = w.c.now;
  merge(4, LATER);
  w.run(LATER, 'red');
  const moves = [{ taskId: null, from: RED, sha: REVERT }, { taskId: 'N-3', from: REVERT, sha: NEXT }, { taskId: 'N-4', from: NEXT, sha: LATER }];
  assert.deepEqual(bisectMoves(w.s.db, 'p1', RED, LATER), moves);
  assert.deepEqual(bisectMoves(w.s.db, 'p1', NEXT, LATER), moves.slice(2));
  const next = w.take();
  assert.ok(next);
  assert.deepEqual((JSON.parse(next.payload) as BisectPayload).merged, [{ task_id: 'N-4', from: NEXT, sha: LATER }]);
  // The story still tells it when it was found, on the task's event and on the project's.
  const events = all<{ at: number; data: string }>(w.s.db, "SELECT at, data FROM events WHERE kind='reverted'");
  assert.equal(events.length, 2);
  for (const e of events) {
    assert.equal(e.at, found);
    assert.equal((JSON.parse(e.data) as { placed_at: number }).placed_at, pushed);
  }
});

test('the failed command comes from the earlier job that named the same task, also past a later one that has none', (t) => {
  const w = leftOpen(t);
  w.c.tick(30 * MIN);
  w.attempt(LOOK_UNKNOWN);
  w.c.tick(30 * MIN);
  w.attempt(LOOK_FOUND);
  const event = one<{ data: string }>(w.s.db, "SELECT data FROM events WHERE task_id='N-2' AND kind='reverted'")!;
  assert.match((JSON.parse(event.data) as { failure: string }).failure, /npm test/);
});

test('a newer red commit does not end the look, and its own search follows afterwards', (t) => {
  const w = world(); t.after(w.s.close);
  w.attempt(UNKNOWN);
  w.run(NEXT, 'red');
  assert.equal(w.take(), null, 'the newer commit waits for the look');
  w.c.tick(30 * MIN);
  const look = w.takeLook();
  assert.equal(w.take(), null, 'and for its answer');
  w.finish(look, LOOK_FOUND);
  assert.equal(w.task().stage, 'ready');
  const next = w.take();
  assert.ok(next);
  const p = JSON.parse(next.payload) as BisectPayload;
  assert.equal(p.red, NEXT);
  assert.equal(p.only_look, undefined);
  assert.equal(w.lines(), 0);
});

test('a newer red commit is searched once the looks are used up', (t) => {
  const w = world(); t.after(w.s.close);
  w.attempt(UNKNOWN);
  w.run(NEXT, 'red');
  for (let i = 0; i < 2; i++) { w.c.tick(30 * MIN); w.finish(w.takeLook(), LOOK_UNKNOWN); }
  const next = w.take();
  assert.ok(next, 'the third job of the old commit was the last');
  assert.equal((JSON.parse(next.payload) as BisectPayload).red, NEXT);
});

for (const [name, answer] of [
  ['push_failed', ran(['culprit_found', 'push_failed'], { culprit: 'N-2' })],
  ['revert_conflict', ran(['culprit_found', 'revert_conflict'], { culprit: 'N-2' })],
  ['already_gone', ran(['culprit_found', 'already_gone'], { culprit: 'N-2' })],
  ['main_rewritten', ran(['culprit_found', 'main_rewritten'], { culprit: 'N-2' })],
  ['error', ran(['culprit_found', 'error'], { culprit: 'N-2' })],
  ['could_not_run', ran(['culprit_found', 'could_not_run'], { culprit: 'N-2' })],
  ['not_run', NOT_RUN],
] as const) {
  test(`no look follows a search that ended on ${name}`, (t) => {
    const w = world(); t.after(w.s.close);
    w.attempt(answer);
    // Named by hand, so that only the way the job ended can rule the look out.
    w.s.db.prepare("UPDATE batches SET culprit_task_id='N-2' WHERE id='b1'").run();
    w.run(NEXT, 'green');
    w.c.tick(DAY);
    assert.equal(w.take(), null);
    assert.equal(w.jobs(), 1);
  });
}

for (const [name, change] of [
  ['the task is no longer merged', "UPDATE tasks SET stage='ready', merged_at=NULL, merged_sha=NULL WHERE id='N-2'"],
  ['the task was merged again since', `UPDATE tasks SET merged_at=${T0 + 100} WHERE id='N-2'`],
  ['the loop is stopped', "UPDATE loops SET state='stopped'"],
  ['the project is no longer Maintained', "UPDATE projects SET stage='development'"],
  ['a full run is going', `INSERT INTO batches (id, project_id, sha, started_at) VALUES ('going','p1','${LATER}',${T0 + 5000})`],
] as const) {
  test(`no look is made while ${name}`, (t) => {
    const w = leftOpen(t);
    w.s.db.exec(change);
    w.c.tick(DAY);
    assert.equal(w.take(), null);
    assert.equal(w.jobs(), 1);
  });
}

test('a task merged again while the look was under way is not touched', (t) => {
  const w = leftOpen(t);
  w.c.tick(30 * MIN);
  const look = w.takeLook();
  w.s.db.prepare("UPDATE tasks SET merged_at=?, merged_sha=? WHERE id='N-2'").run(w.c.now, LATER);
  const before = { ...w.task() };
  w.finish(look, LOOK_FOUND);
  assert.deepEqual({ ...w.task() }, before);
});

test('push_failed from the look ends it for good', (t) => {
  const w = leftOpen(t);
  w.c.tick(30 * MIN);
  w.attempt(LOOK_GONE);
  assert.equal(w.task().stage, 'merged');
  w.c.tick(DAY);
  assert.equal(w.take(), null);
  assert.equal(w.jobs(), 2);
});

test('revert_unknown from the look is followed by one more after the rest, and by no fourth job', (t) => {
  const w = leftOpen(t);
  w.c.tick(30 * MIN);
  w.attempt(LOOK_UNKNOWN);
  w.c.tick(30 * MIN - 1);
  assert.equal(w.take(), null);
  w.c.tick(1);
  w.finish(w.takeLook(), LOOK_UNKNOWN);
  for (let i = 0; i < 3; i++) { w.c.tick(DAY); assert.equal(w.take(), null); }
  assert.equal(w.jobs(), 3);
  assert.equal(w.task().stage, 'merged');
});

test('a look that was lost or failed is followed at once, within the 3 jobs', (t) => {
  const w = leftOpen(t);
  w.c.tick(30 * MIN);
  w.s.db.prepare("UPDATE jobs SET state='lost', ended_at=? WHERE id=?").run(w.c.now, w.takeLook());
  w.finish(w.takeLook(), { error: 'the runner failed' });
  w.c.tick(DAY);
  assert.equal(w.take(), null);
  assert.equal(w.jobs(), 3);
});

test('the look writes no line about searching a red main line again', (t) => {
  const w = leftOpen(t);
  for (let i = 0; i < 2; i++) {
    assert.equal(w.take(), null);
    w.c.tick(30 * MIN);
    w.finish(w.takeLook(), LOOK_UNKNOWN);
  }
  w.c.tick(DAY);
  w.take();
  assert.equal(w.lines(), 0);
});
