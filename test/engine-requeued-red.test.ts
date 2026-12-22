// A task already in work when the main line turns red: when its checks fail on a command the main line itself fails, the
// attempt is not counted and the task waits for the main line. Every other failure counts, as on a green main line.
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyBatchResult, startBatch } from '../server/engine/batch.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { all, clock, joinMachine, one, seedProject } from './helpers/engine.ts';

const MAIN = 'npm test';
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['one'] };

interface Opts { stage?: 'prototype' | 'development' | 'maintained'; priority?: string; kind?: string; maxAttempts?: number; sensitive?: boolean }

/** One task N-1 that is being built on a green main line. `turnRed` records a whole-suite run that found `MAIN` failing. */
function world(o: Opts = {}) {
  const s = setup(); const c = clock(); const ctx = s.app.engine;
  ctx.now = () => c.now;
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { projectStage: o.stage ?? 'development', maxAttempts: o.maxAttempts ?? 3, files: ['one'] });
  s.db.prepare("UPDATE tasks SET priority=?, kind=? WHERE id='N-1'").run(o.priority ?? 'medium', o.kind ?? 'feature');
  if (o.sensitive) s.db.prepare("INSERT INTO sensitive_areas (id, project_id, name, globs) VALUES ('a1','p1','Sign-in','[\"one\"]')").run();
  const claim = (): ClaimedJob | null => { c.tick(); return claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 }); };
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  const build = claim()!;
  assert.equal(build.payload.kind, 'build');
  const batch = (failing: string[]) => {
    const id = startBatch(s.db, 'p1', 'feed123', c.tick())!;
    applyBatchResult(s.db, id, failing.length ? { result: 'red', failures: failing.map((cmd) => ({ cmd, expect: 'exit0', exit: 1 })) } : { result: 'green' }, c.tick());
  };
  const turnRed = (failing = [MAIN, 'npm run build']) => batch(failing);
  const turnGreen = () => batch([]);
  /** The build succeeds and then the checks fail on `cmd`. */
  const failChecks = (cmd: string, job = build) => {
    finish(job, BUILD_OK);
    const checks = claim()!;
    assert.equal(checks.payload.kind, 'checks');
    finish(checks, { outcome: 'failed', failed: { cmd, exit: 1, output_tail: 'not ok' } });
  };
  const task = () => one<{ stage: string; attempts_count: number }>(s.db, "SELECT stage, attempts_count FROM tasks WHERE id='N-1'");
  const attempt = () => one<any>(s.db, "SELECT outcome, counted, fail_code, fail_tech, fail_plain FROM attempts WHERE task_id='N-1' ORDER BY n DESC LIMIT 1");
  const waits = () => all<{ phase: string }>(s.db, "SELECT phase FROM phases WHERE task_id='N-1' AND ended_at IS NULL").map((p) => p.phase);
  const assertCounted = () => {
    assert.equal(attempt().outcome, 'checks_failed');
    assert.equal(attempt().counted, 1);
    assert.equal(task().attempts_count, 1);
  };
  return { s, claim, failChecks, turnRed, turnGreen, task, attempt, waits, assertCounted };
}

for (const stage of ['development', 'maintained'] as const) {
  test(`${stage}: a check the main line fails itself does not count, and the task waits until the main line works`, (t) => {
    // One try allowed: a counted failure would stop the task and ask the owner.
    const w = world({ stage, maxAttempts: 1 }); t.after(w.s.close);
    w.turnRed();
    w.failChecks(MAIN);

    const a = w.attempt();
    assert.equal(a.outcome, 'requeued_red');
    assert.equal(a.counted, 0);
    assert.equal(a.fail_code, 'requeued_red');
    assert.match(a.fail_tech, /main line was red.*npm test/);
    assert.match(a.fail_plain, /main line.*does not count/);
    assert.doesNotMatch(a.fail_plain, /npm/);
    assert.equal(w.task().stage, 'ready');
    assert.equal(w.task().attempts_count, 0);
    assert.equal(all(w.s.db, 'SELECT 1 FROM questions').length, 0);

    // In development the red run also made a repair task. It is set aside, so only N-1 could be built.
    w.s.db.prepare("UPDATE tasks SET stage='dropped' WHERE kind='repair'").run();
    // Take all the work there is while red (maintained: the culprit search). None of it is N-1.
    let taken = 0;
    while (w.claim()) assert.ok(++taken < 5);
    assert.equal(w.task().stage, 'ready');
    assert.deepEqual(w.waits(), ['waiting_red']);

    w.turnGreen();
    const again = w.claim();
    assert.equal(again?.payload.kind, 'build');
    assert.equal(w.task().stage, 'building');
    assert.deepEqual(w.waits(), ['building']);
  });
}

test('a command the main line does not fail counts', (t) => {
  const w = world(); t.after(w.s.close);
  w.turnRed();
  w.failChecks('npm run typecheck');
  w.assertCounted();
});

test('only the latest red run says what the main line fails', (t) => {
  const w = world(); t.after(w.s.close);
  w.turnRed([MAIN]);
  w.turnRed(['npm run build']);
  w.failChecks(MAIN);
  w.assertCounted();
});

test('a repair task counts its failure', (t) => {
  const w = world({ kind: 'repair' }); t.after(w.s.close);
  w.turnRed();
  w.failChecks(MAIN);
  w.assertCounted();
});

test('a Critical task counts its failure', (t) => {
  const w = world({ priority: 'critical' }); t.after(w.s.close);
  w.turnRed();
  w.failChecks(MAIN);
  w.assertCounted();
});

test('a prototype project counts the failure, also where a sensitive area holds the change to stricter rules', (t) => {
  const w = world({ stage: 'prototype', sensitive: true }); t.after(w.s.close);
  w.turnRed();
  w.failChecks(MAIN);
  w.assertCounted();
});

test('a green main line counts the failure, also after an earlier red run', (t) => {
  const w = world(); t.after(w.s.close);
  w.turnRed();
  w.turnGreen();
  w.failChecks(MAIN);
  w.assertCounted();
});
