// A lesson counts each time it is sent to an engineer (build job) or a reviewer (review job), in the transaction that creates the job.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import type { BuildPayload, ClaimedJob, JobResult, ReviewPayload } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const slots = { free_engineer_slots: 1, free_test_slots: 1 };
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] };

function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at) VALUES ('p2','O','Other',?,'development',1)").run(m.machine_id);
  let n = 0;
  const lesson = (project: string | null, text: string, active = 1) => {
    const id = `l${++n}`;
    s.db.prepare("INSERT INTO lessons (id, project_id, text, source, active) VALUES (?,?,?,'feedback',?)").run(id, project, text, active);
    return id;
  };
  const used = (id: string) => one<{ used: number }>(s.db, 'SELECT used FROM lessons WHERE id=?', id).used;
  const claim = () => claimWork(ctx, m.machine_id, slots)!;
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  /** Takes the task through its build and tests; returns the review job. */
  const toReview = () => {
    c.tick(1000); const build = claim(); finish(build, BUILD_OK);
    c.tick(1000); const checks = claim(); finish(checks, { outcome: 'passed' });
    c.tick(1000); return claim();
  };
  return { s, lesson, used, claim, finish, toReview, c };
}

test('a claim that creates a build job counts the lessons it sends, and the review counts them again', (t) => {
  const w = world(t);
  const a = w.lesson('p1', 'keep it small'); const b = w.lesson(null, 'name things plainly');
  w.c.tick(1000);
  const build = w.claim();
  assert.equal(build.payload.kind, 'build');
  assert.deepEqual((build.payload as BuildPayload).lessons, ['name things plainly', 'keep it small']);
  assert.equal(w.used(a), 1); assert.equal(w.used(b), 1);
  w.finish(build, BUILD_OK);
  w.c.tick(1000); const checks = w.claim();
  assert.equal(checks.payload.kind, 'checks');
  assert.equal(w.used(a), 1, 'a checks job counts nothing');
  w.finish(checks, { outcome: 'passed' });
  w.c.tick(1000); const review = w.claim();
  assert.equal(review.payload.kind, 'review');
  assert.deepEqual((review.payload as ReviewPayload).lessons, ['name things plainly', 'keep it small']);
  assert.equal(w.used(a), 2); assert.equal(w.used(b), 2);
  w.finish(review, { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: 'fine' } });
  const merge = w.claim();
  assert.equal(merge.payload.kind, 'merge');
  assert.equal(w.used(a), 2, 'a merge job counts nothing');
});

test('inactive lessons and lessons of another project are not counted', (t) => {
  const w = world(t);
  const mine = w.lesson('p1', 'mine'); const off = w.lesson('p1', 'switched off', 0); const other = w.lesson('p2', 'elsewhere');
  w.toReview();
  assert.equal(w.used(mine), 2);
  assert.equal(w.used(off), 0); assert.equal(w.used(other), 0);
});

test('lessons beyond the 10 that are sent are not counted', (t) => {
  const w = world(t);
  const ids = Array.from({ length: 12 }, (_, i) => w.lesson('p1', `lesson ${i + 1}`));
  w.c.tick(1000); const build = w.claim();
  assert.equal((build.payload as BuildPayload).lessons!.length, 10);
  assert.deepEqual(ids.map(w.used), [0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
});

test('a task with no lessons to send changes nothing', (t) => {
  const w = world(t);
  const other = w.lesson('p2', 'elsewhere');
  w.toReview();
  assert.equal(w.used(other), 0);
});
