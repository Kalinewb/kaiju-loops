// A bisect after a revert still has its chain: the reverted task's original move and the revert commit stay in the main
// line's list of moves, kept by the task's 'reverted' event. The revert is made by a real finished bisect job.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { createJob, leaseJob } from '../server/engine/jobs.ts';
import { bisectMoves } from '../server/engine/bisect-moves.ts';
import { finishWork } from '../server/engine/report.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const RED_SHA = 'a'.repeat(40);
const REVERT_SHA = 'b'.repeat(40);
const min = (n: number) => T0 + n * 60000;

function merge(db: DatabaseSync, seq: number, sha: string, at: number) {
  const id = `N-${seq}`;
  addTask(db, id, seq, { stage: 'merged' });
  db.prepare('UPDATE tasks SET merged_at=?, merged_sha=? WHERE id=?').run(min(at), sha, id);
  return id;
}

/** N-2 merged as g (minute 1), N-3 as a (2), N-4 as b (3, the culprit), N-5 as r (4). */
function world() {
  const s = setup(); const c = clock(min(10)); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { projectStage: 'maintained' });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  merge(s.db, 2, 'g', 1); merge(s.db, 3, 'a', 2); merge(s.db, 4, 'b', 3); merge(s.db, 5, RED_SHA, 4);
  s.db.prepare("INSERT INTO batches (id, project_id, sha, from_sha, started_at, ended_at, result, failures) VALUES ('b-red','p1',?,'g',?,?,'red','[]')")
    .run(RED_SHA, min(5), min(6));
  /** Runs a bisect job that reverts N-4 as REVERT_SHA, through finishWork as the runner's report would. */
  const revert = () => {
    const id = createJob(s.db, { kind: 'bisect', projectId: 'p1', machineId: m.machine_id, payload: {
      kind: 'bisect', project: { id: 'p1', key: 'N', name: 'Notch', repo_url: null, main_branch: 'main' }, green: 'g', red: RED_SHA,
      merged: [], checks: [{ cmd: 'npm test', expect: 'exit0' }], timeout_s: 60,
    } }, c.now);
    leaseJob(s.db, id, c.now, ctx.leaseMs);
    finishWork(ctx, m.machine_id, id, { result: { outcome: 'done', culprit: 'N-4', revert_sha: REVERT_SHA, suspects: ['N-4'],
      outcomes: [{ code: 'culprit_found', tech: 'N-4 broke it' }, { code: 'reverted', tech: 'reverted N-4' }] } } as never);
  };
  return { s, c, revert };
}

/** An older event: what finishBisect wrote before merged_at was kept. */
function oldEvent(db: DatabaseSync, taskId: string, at: number, data: object) {
  db.prepare("INSERT INTO events (id, at, project_id, task_id, actor_kind, kind, text_code, text_tech, text_plain, text_plain_by, data) VALUES (?,?,'p1',?,'system','reverted','reverted','t','p','template',?)")
    .run(randomUUID(), at, taskId, JSON.stringify(data));
}

test('a finished bisect job writes the culprit\'s merged_at into its reverted event', (t) => {
  const w = world(); t.after(w.s.close);
  w.revert();
  const ev = one<any>(w.s.db, "SELECT * FROM events WHERE task_id='N-4' AND kind='reverted'");
  const data = JSON.parse(ev.data);
  assert.equal(data.merged_at, min(3));
  assert.equal(data.merged_sha, 'b');
  assert.equal(data.revert_sha, REVERT_SHA);
  assert.equal(one<any>(w.s.db, "SELECT merged_at FROM tasks WHERE id='N-4'").merged_at, null, 'the task itself is cleared as before');
});

test('a range that spans a revert lists the original move, then the revert move with no task, chained', (t) => {
  const w = world(); t.after(w.s.close);
  w.revert();
  merge(w.s.db, 6, 'c', 11); merge(w.s.db, 7, 'd', 12);
  assert.deepEqual(bisectMoves(w.s.db, 'p1', 'a', 'd'), [
    { taskId: 'N-4', from: 'a', sha: 'b' },
    { taskId: 'N-5', from: 'b', sha: RED_SHA },
    { taskId: null, from: RED_SHA, sha: REVERT_SHA },
    { taskId: 'N-6', from: REVERT_SHA, sha: 'c' },
    { taskId: 'N-7', from: 'c', sha: 'd' },
  ]);
});

test('a green commit that is the revert commit is found and the moves after it are returned', (t) => {
  const w = world(); t.after(w.s.close);
  w.revert();
  merge(w.s.db, 6, 'c', 11); merge(w.s.db, 7, 'd', 12);
  assert.deepEqual(bisectMoves(w.s.db, 'p1', REVERT_SHA, 'd'), [
    { taskId: 'N-6', from: REVERT_SHA, sha: 'c' },
    { taskId: 'N-7', from: 'c', sha: 'd' },
  ]);
  assert.deepEqual(bisectMoves(w.s.db, 'p1', REVERT_SHA, 'c'), [{ taskId: 'N-6', from: REVERT_SHA, sha: 'c' }]);
});

test('a task reverted and merged again appears twice, the old move and the new move', (t) => {
  const w = world(); t.after(w.s.close);
  w.revert();
  w.s.db.prepare("UPDATE tasks SET stage='merged', merged_at=?, merged_sha='b2' WHERE id='N-4'").run(min(12));
  merge(w.s.db, 6, 'c', 13);
  assert.deepEqual(bisectMoves(w.s.db, 'p1', 'a', 'c'), [
    { taskId: 'N-4', from: 'a', sha: 'b' },
    { taskId: 'N-5', from: 'b', sha: RED_SHA },
    { taskId: null, from: RED_SHA, sha: REVERT_SHA },
    { taskId: 'N-4', from: REVERT_SHA, sha: 'b2' },
    { taskId: 'N-6', from: 'b2', sha: 'c' },
  ]);
});

test('an event written before merged_at was kept does not crash and still gives its revert move', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("UPDATE tasks SET stage='ready', merged_at=NULL, merged_sha=NULL WHERE id='N-4'").run();
  oldEvent(w.s.db, 'N-4', min(7), { job_id: 'j', batch_id: null, revert_sha: REVERT_SHA, merged_sha: 'b' });
  merge(w.s.db, 6, 'c', 11);
  assert.deepEqual(bisectMoves(w.s.db, 'p1', REVERT_SHA, 'c'), [{ taskId: 'N-6', from: REVERT_SHA, sha: 'c' }]);
  assert.deepEqual(bisectMoves(w.s.db, 'p1', 'g', 'c'), [
    { taskId: 'N-3', from: 'g', sha: 'a' },
    { taskId: 'N-5', from: 'a', sha: RED_SHA },
    { taskId: null, from: RED_SHA, sha: REVERT_SHA },
    { taskId: 'N-6', from: REVERT_SHA, sha: 'c' },
  ]);
  assert.equal(bisectMoves(w.s.db, 'p1', 'a', 'b'), null, 'the original move cannot be placed without merged_at');
});

test('the project\'s own reverted event adds no second move for the same revert commit', (t) => {
  const w = world(); t.after(w.s.close);
  w.revert();
  assert.equal(all(w.s.db, "SELECT 1 FROM events WHERE kind='reverted'").length, 2, 'one for the task, one for the project');
  assert.equal(bisectMoves(w.s.db, 'p1', 'g', REVERT_SHA)!.filter((x) => x.sha === REVERT_SHA).length, 1);
});
