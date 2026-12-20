import test from 'node:test';
import assert from 'node:assert/strict';
import { BATCH_CODES, RED_RETRY_MS, applyBatchResult, batchWords, isBatchDue, startBatch } from '../server/engine/batch.ts';
import type { BatchFailure } from '../server/engine/batch.ts';
import { claimWork } from '../server/engine/claim.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const HOUR = 3600_000;
const FAILS: BatchFailure[] = [{ cmd: 'npm test', exit: 1 }, { cmd: './lint.sh', expect: 'contains:clean', exit: 0 }];

/** A project with a running loop and no ready work; `merge` adds a merged task. */
function world(projectStage: 'prototype' | 'development' | 'maintained' = 'development') {
  const s = setup();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { projectStage });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  const merge = (at: number) => {
    // The next free number: a repair task takes one too.
    const seq = one<{ n: number }>(s.db, 'SELECT max(seq) + 1 AS n FROM tasks').n;
    const id = `N-${seq}`;
    addTask(s.db, id, seq, { stage: 'merged' });
    s.db.prepare('UPDATE tasks SET merged_at=?, merged_sha=? WHERE id=?').run(at, `sha-${id}`, id);
  };
  const due = (now: number) => isBatchDue(s.db, 'p1', now);
  /** A whole run: started at `at`, finished a second later. */
  const run = (at: number, result: 'green' | 'red' | 'not_run', sha = 'abc1234') => {
    const id = startBatch(s.db, 'p1', sha, at)!;
    assert.ok(id);
    return { id, ...applyBatchResult(s.db, id, result === 'red' ? { result, failures: FAILS } : { result }, at + 1000) };
  };
  const project = () => one<any>(s.db, "SELECT * FROM projects WHERE id='p1'");
  const events = () => all<any>(s.db, "SELECT * FROM events WHERE kind IN ('red','green') ORDER BY at");
  const repairs = () => all<any>(s.db, "SELECT * FROM tasks WHERE kind='repair' ORDER BY seq");
  return { s, m, merge, due, run, project, events, repairs };
}

test('nothing is due without a merge when there is no run yet, and the first merge makes one due', (t) => {
  const w = world(); t.after(w.s.close);
  assert.equal(w.due(T0 + 100 * HOUR), false);
  w.merge(T0);
  assert.equal(w.due(T0 + 1), true);
  assert.equal(isBatchDue(w.s.db, 'nothing', T0), false);
});

test('due after batch_merges merges since the last finished run', (t) => {
  const w = world(); t.after(w.s.close);
  w.run(T0, 'green');
  for (let i = 1; i <= 4; i++) w.merge(T0 + i * 1000);
  assert.equal(w.due(T0 + HOUR), false);
  w.merge(T0 + 5000);
  assert.equal(w.due(T0 + HOUR), true);
  w.s.db.prepare("UPDATE loops SET batch_merges=6 WHERE project_id='p1'").run();
  assert.equal(w.due(T0 + HOUR), false);
});

test('due with one merge once batch_age_s has passed, and never for age alone', (t) => {
  const w = world(); t.after(w.s.close);
  w.run(T0, 'green');
  const end = T0 + 1000;
  assert.equal(w.due(end + 100 * HOUR), false);
  w.merge(T0 + 2000);
  assert.equal(w.due(end + 6 * HOUR - 1), false);
  assert.equal(w.due(end + 6 * HOUR), true);
});

test('a merge made while a run was going counts for the next one; the tested commit does not', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("UPDATE loops SET batch_merges=1 WHERE project_id='p1'").run();
  w.merge(T0);
  const id = startBatch(w.s.db, 'p1', 'sha-N-2', T0)!;
  applyBatchResult(w.s.db, id, { result: 'green' }, T0 + HOUR);
  assert.equal(w.due(T0 + HOUR), false, 'the merge that is the tested commit is covered');
  w.merge(T0 + 1000);
  assert.equal(w.due(T0 + HOUR), true);
});

test('while red: every new merge, or 6 hours without one', (t) => {
  const w = world(); t.after(w.s.close);
  w.run(T0, 'red');
  const end = T0 + 1000;
  assert.equal(w.due(end + RED_RETRY_MS - 1), false);
  assert.equal(w.due(end + RED_RETRY_MS), true);
  w.merge(T0 + 2000);
  assert.equal(w.due(T0 + 3000), true);
});

test('never due while a run is going, and only one can be started', (t) => {
  const w = world(); t.after(w.s.close);
  for (let i = 1; i <= 9; i++) w.merge(T0 + i);
  const id = startBatch(w.s.db, 'p1', 'abc1234', T0 + HOUR);
  assert.ok(id);
  assert.equal(w.due(T0 + 100 * HOUR), false);
  assert.equal(startBatch(w.s.db, 'p1', 'def5678', T0 + HOUR), null);
  assert.equal(startBatch(w.s.db, 'nothing', 'def5678', T0), null);
});

test('a run starts from the last green commit', (t) => {
  const w = world(); t.after(w.s.close);
  w.run(T0, 'green', 'aaaaaaa');
  w.run(T0 + HOUR, 'red', 'bbbbbbb');
  const id = startBatch(w.s.db, 'p1', 'ccccccc', T0 + 2 * HOUR)!;
  assert.deepEqual({ ...one<any>(w.s.db, 'SELECT sha, from_sha, started_at, ended_at, result FROM batches WHERE id=?', id) },
    { sha: 'ccccccc', from_sha: 'aaaaaaa', started_at: T0 + 2 * HOUR, ended_at: null, result: null });
});

test('red in development stores the failures, the red texts, an event and one ready Critical repair task', (t) => {
  const w = world(); t.after(w.s.close);
  const r = w.run(T0, 'red');
  assert.equal(r.outcome, 'red');
  const batch = one<any>(w.s.db, 'SELECT * FROM batches WHERE id=?', r.id);
  assert.equal(batch.result, 'red');
  assert.equal(batch.ended_at, T0 + 1000);
  assert.deepEqual(JSON.parse(batch.failures), FAILS);
  const p = w.project();
  assert.equal(p.red_since, T0 + 1000);
  assert.equal(p.red_code, 'red_main_development');
  assert.match(p.red_tech, /npm test; \.\/lint\.sh/);
  assert.match(p.red_plain, /^Notch: the tests fail on its main line since \d\d:\d\d\. 2 checks fail\./);
  assert.equal(p.red_plain_by, 'template');
  const [task, ...more] = w.repairs();
  assert.equal(more.length, 0);
  assert.equal(task.id, r.repairTaskId);
  assert.equal(task.stage, 'ready');
  assert.equal(task.priority, 'critical');
  assert.equal(task.source, 'batch');
  assert.equal(task.source_ref, r.id);
  assert.equal(task.priority_reason_code, 'priority_repair');
  assert.deepEqual(JSON.parse(task.checks), [{ cmd: 'npm test', expect: 'exit0' }, { cmd: './lint.sh', expect: 'contains:clean' }]);
  assert.equal(one<any>(w.s.db, 'SELECT phase FROM phases WHERE task_id=? AND ended_at IS NULL', task.id).phase, 'waiting_start');
  const [e] = w.events();
  assert.equal(e.kind, 'red');
  assert.equal(e.task_id, task.id);
  assert.equal(e.text_plain, p.red_plain);
});

test('the repair task can be claimed', (t) => {
  const w = world(); t.after(w.s.close);
  w.run(T0, 'red');
  const ctx = makeCtx(w.s.db, clock(T0 + 2000));
  const job = claimWork(ctx, w.m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  assert.equal(job?.payload.task.id, w.repairs()[0].id);
});

test('a second red run keeps red_since and makes no second repair task while one is open', (t) => {
  const w = world(); t.after(w.s.close);
  w.run(T0, 'red');
  const again = w.run(T0 + HOUR, 'red');
  assert.equal(again.repairTaskId, undefined);
  assert.equal(w.project().red_since, T0 + 1000);
  assert.equal(w.repairs().length, 1);
  assert.equal(w.events().length, 2);
  w.s.db.prepare("UPDATE tasks SET stage='held' WHERE kind='repair'").run();
  assert.equal(w.run(T0 + 2 * HOUR, 'red').repairTaskId, undefined, 'a held repair is still open');
  w.s.db.prepare("UPDATE tasks SET stage='merged' WHERE kind='repair'").run();
  assert.ok(w.run(T0 + 3 * HOUR, 'red').repairTaskId);
  assert.equal(w.repairs().length, 2);
});

for (const stage of ['prototype', 'maintained'] as const) {
  test(`red in a ${stage} project records it with that stage's words and creates no task`, (t) => {
    const w = world(stage); t.after(w.s.close);
    assert.equal(w.run(T0, 'red').repairTaskId, undefined);
    assert.equal(w.project().red_code, `red_main_${stage}`);
    assert.equal(w.events().length, 1);
    assert.equal(w.repairs().length, 0);
  });
}

test('green ends a red main line: the fields are cleared and an event says so', (t) => {
  const w = world(); t.after(w.s.close);
  w.run(T0, 'red');
  const r = w.run(T0 + HOUR, 'green');
  assert.equal(r.turnedGreen, true);
  const p = w.project();
  for (const k of ['red_since', 'red_code', 'red_tech', 'red_plain', 'red_plain_by']) assert.equal(p[k], null, k);
  const e = w.events()[1];
  assert.equal(e.kind, 'green');
  assert.equal(e.text_code, 'green_main');
  assert.match(e.text_tech, /was red since \d\d:\d\d/);
  assert.equal(e.text_plain, 'Notch: the tests pass again on its main line. Work goes on as usual.');
});

test('green on a green main line writes no event', (t) => {
  const w = world(); t.after(w.s.close);
  assert.equal(w.run(T0, 'green').turnedGreen, undefined);
  assert.equal(w.events().length, 0);
});

test('a run that could not run changes nothing and is due again', (t) => {
  const w = world(); t.after(w.s.close);
  w.run(T0, 'red');
  const before = { ...w.project() };
  w.merge(T0 + 2000);
  const r = w.run(T0 + HOUR, 'not_run');
  assert.equal(r.outcome, 'not_run');
  assert.deepEqual({ ...w.project() }, before);
  assert.equal(w.repairs().length, 1);
  assert.equal(w.events().length, 1);
  assert.equal(w.due(T0 + HOUR + 2000), true);
});

test('a repeated result for an ended run, or one for no run, changes nothing', (t) => {
  const w = world(); t.after(w.s.close);
  const { id } = w.run(T0, 'red');
  const notRun = w.run(T0 + HOUR, 'not_run').id;
  const snapshot = () => JSON.stringify(['projects', 'batches', 'tasks', 'events', 'changes', 'phases'].map((table) => all(w.s.db, `SELECT * FROM ${table}`)));
  const before = snapshot();
  for (const batch of [id, notRun, 'nothing']) {
    assert.equal(applyBatchResult(w.s.db, batch, { result: 'green' }, T0 + 2 * HOUR).outcome, 'ignored');
    assert.equal(applyBatchResult(w.s.db, batch, { result: 'red', failures: FAILS }, T0 + 2 * HOUR).outcome, 'ignored');
  }
  assert.equal(snapshot(), before);
});

test('a red result that names nothing is refused', (t) => {
  const w = world(); t.after(w.s.close);
  const id = startBatch(w.s.db, 'p1', 'abc1234', T0)!;
  assert.throws(() => applyBatchResult(w.s.db, id, { result: 'red', failures: [] }, T0), /at least one failing command/);
  assert.equal(w.project().red_since, null);
});

test('every text of this file has a code and both wordings, and the plain one is plain', () => {
  for (const code of BATCH_CODES) {
    const w = batchWords(code, { project: 'Notch', since: '01:22' });
    assert.equal(w.code, code);
    assert.ok(w.tech && w.plain && w.tech !== w.plain);
    assert.doesNotMatch(w.plain, /\b[A-Z]{1,3}-\d+\b|[0-9a-f]{7,}|npm|\.sh\b|batch|undefined/);
  }
});
