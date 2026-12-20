import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { finishWork } from '../server/engine/report.ts';
import { getJob } from '../server/engine/jobs.ts';
import type { BuildPayload, ChecksPayload, ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const slots = { free_engineer_slots: 1, free_test_slots: 1 };
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] };

function world(opts: Parameters<typeof seedProject>[2] = {}) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run(); // the loop's own limit (engineers_max) is what the tests vary
  seedProject(s.db, m.machine_id, opts);
  const claim = () => claimWork(ctx, m.machine_id, slots);
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  return { s, c, ctx, m, claim, finish };
}

test('a task walks ready -> merged: every phase follows the one before, every wait has a cause, and the rows say what happened', (t) => {
  const w = world(); t.after(w.s.close);
  w.c.tick(5000);
  const build = w.claim()!;
  assert.equal(build.payload.kind, 'build');
  assert.equal((build.payload as BuildPayload).attempt.branch, 'loop/N-1-a1');
  assert.equal(one(w.s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'building');
  w.c.tick(60_000); assert.equal(w.finish(build, BUILD_OK).ignored, false);
  const checks = w.claim()!;
  assert.equal(checks.payload.kind, 'checks');
  assert.equal((checks.payload as ChecksPayload).head_sha, 'abc1234');
  w.c.tick(2000); w.finish(checks, { outcome: 'passed' });
  const review = w.claim()!; assert.equal(review.payload.kind, 'review');
  w.c.tick(2000); w.finish(review, { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: 'fine' } });
  const merge = w.claim()!; assert.equal(merge.payload.kind, 'merge');
  w.c.tick(2000); w.finish(merge, { outcome: 'merged', sha: 'cafe1234' });

  const task = one<any>(w.s.db, "SELECT * FROM tasks WHERE id='N-1'");
  assert.equal(task.stage, 'merged'); assert.equal(task.merged_sha, 'cafe1234'); assert.ok(task.merged_at);
  assert.match(task.assign_reason_plain, /./); assert.equal(task.assign_reason_plain_by, 'template');

  const attempts = all<any>(w.s.db, 'SELECT * FROM attempts');
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].outcome, 'merged'); assert.equal(attempts[0].counted, 1); assert.equal(attempts[0].head_sha, 'cafe1234'); assert.deepEqual(JSON.parse(attempts[0].files_changed), ['built.txt']);
  assert.equal(JSON.parse(attempts[0].review_verdict).pass, true);

  const phases = all<any>(w.s.db, 'SELECT * FROM phases WHERE task_id=? ORDER BY started_at, rowid', 'N-1');
  assert.deepEqual(phases.map((p) => p.phase), ['waiting_start', 'building', 'waiting_tests', 'tests', 'review', 'merging']);
  assert.equal(phases[0].started_at, T0, 'the wait began when the task became ready');
  for (let i = 1; i < phases.length; i++) assert.equal(phases[i].started_at, phases[i - 1].ended_at, `no gap before ${phases[i].phase}`);
  assert.equal(phases.at(-1).ended_at, w.c.now, 'the last phase ends at the merge');
  for (const p of phases.filter((x) => x.phase.startsWith('waiting_'))) assert.ok(p.cause_code && p.cause_tech && p.cause_plain, `${p.phase} has a cause in both wordings`);

  const events = all<any>(w.s.db, 'SELECT * FROM events ORDER BY at, rowid');
  assert.deepEqual(events.map((e) => e.kind), ['assigned', 'merged']);
  for (const e of events) { assert.ok(e.text_tech && e.text_plain); assert.equal(e.text_plain_by, 'template'); assert.notEqual(e.text_tech, e.text_plain); }
  assert.ok(all(w.s.db, "SELECT 1 FROM changes WHERE table_name='tasks' AND row_id='N-1'").length >= 5, 'each move is in the undo log');
  const topics = new Set(w.ctx.seen.map((m) => m.topic));
  for (const topic of ['tasks', 'events']) assert.ok(topics.has(topic as 'tasks'), `the screens were told about ${topic}`);
  assert.ok(w.ctx.seen.every((m) => m.project === 'N' || m.topic === 'machines'));
  assert.equal(all(w.s.db, "SELECT 1 FROM jobs WHERE state<>'done'").length, 0);
});

test('a Prototype skips the review', (t) => {
  const w = world({ projectStage: 'prototype' }); t.after(w.s.close);
  w.finish(w.claim()!, BUILD_OK);
  w.finish(w.claim()!, { outcome: 'passed' });
  assert.equal(w.claim()!.payload.kind, 'merge');
  assert.deepEqual(all<any>(w.s.db, 'SELECT phase FROM phases ORDER BY started_at, rowid').map((p) => p.phase), ['waiting_start', 'building', 'waiting_tests', 'tests', 'merging']);
});

test('a failed check sends the task back: attempts_count 1, a fail text in both wordings, and a new attempt is a new row', (t) => {
  const w = world(); t.after(w.s.close);
  w.finish(w.claim()!, BUILD_OK);
  w.finish(w.claim()!, { outcome: 'failed', failed: { cmd: 'test -f built.txt', exit: 1, output_tail: 'no such file' } });
  const task = one<any>(w.s.db, "SELECT * FROM tasks WHERE id='N-1'");
  assert.equal(task.stage, 'ready'); assert.equal(task.attempts_count, 1);
  const a = one<any>(w.s.db, 'SELECT * FROM attempts');
  assert.equal(a.outcome, 'checks_failed'); assert.equal(a.counted, 1); assert.equal(a.fail_code, 'checks_failed');
  assert.match(a.fail_tech, /test -f built\.txt \(exit 1\)/); assert.match(a.fail_plain, /tests did not pass/); assert.equal(a.fail_plain_by, 'template');
  assert.notEqual(a.fail_tech, a.fail_plain);
  assert.equal(one<any>(w.s.db, "SELECT phase FROM phases WHERE ended_at IS NULL").phase, 'waiting_start');
  // The next engineer is told what went wrong.
  const again = w.claim()!;
  assert.equal(again.payload.kind, 'build');
  assert.equal((again.payload as BuildPayload).attempt.n, 2);
  assert.match((again.payload as BuildPayload).last_failure ?? '', /no such file/);
});

test('the third counted failure asks a question instead of starting a fourth attempt', (t) => {
  const w = world(); t.after(w.s.close);
  for (let i = 0; i < 3; i++) {
    w.finish(w.claim()!, BUILD_OK);
    w.finish(w.claim()!, { outcome: 'failed', failed: { cmd: 'npm test', exit: 1, output_tail: '' } });
  }
  const task = one<any>(w.s.db, "SELECT * FROM tasks WHERE id='N-1'");
  assert.equal(task.stage, 'held'); assert.equal(task.attempts_count, 3);
  assert.equal(w.claim(), null, 'nothing is claimed: the task waits for the owner');
  assert.equal(all(w.s.db, 'SELECT 1 FROM attempts').length, 3);
  const q = all<any>(w.s.db, 'SELECT * FROM questions');
  assert.equal(q.length, 1); assert.equal(q[0].state, 'open'); assert.equal(q[0].task_id, 'N-1'); assert.equal(q[0].body_code, 'question_attempts_cap');
  assert.ok(q[0].body_tech && q[0].body_plain); assert.ok(JSON.parse(q[0].choices).length >= 2);
  const held = one<any>(w.s.db, 'SELECT * FROM phases WHERE ended_at IS NULL');
  assert.equal(held.phase, 'held'); assert.ok(held.cause_plain);
  assert.ok(w.ctx.seen.some((m) => m.topic === 'questions'));
  assert.ok(all<any>(w.s.db, 'SELECT kind FROM events').some((e) => e.kind === 'question'));
});

test('the third attempt uses the next tier up, and says why', (t) => {
  const w = world({ maxAttempts: 5 }); t.after(w.s.close);
  for (let i = 0; i < 2; i++) { w.finish(w.claim()!, BUILD_OK); w.finish(w.claim()!, { outcome: 'failed', failed: { cmd: 'x', exit: 1, output_tail: '' } }); }
  const third = w.claim()!.payload as BuildPayload;
  assert.equal(third.role.tier, 'strong');
  assert.ok(all<any>(w.s.db, 'SELECT kind FROM events').some((e) => e.kind === 'escalated'));
});

test('a lease that expires marks the job and the attempt lost, not counted, with an asleep phase and its cause', (t) => {
  const w = world(); t.after(w.s.close);
  const build = w.claim()!;
  assert.deepEqual(expireLeases(w.ctx, w.c.now + 119_000), [], 'not yet');
  const lost = expireLeases(w.ctx, w.c.now + 121_000);
  assert.equal(lost.length, 1);
  assert.equal(getJob(w.s.db, build.id)!.state, 'lost');
  const a = one<any>(w.s.db, 'SELECT * FROM attempts');
  assert.equal(a.outcome, 'lost'); assert.equal(a.counted, 0); assert.ok(a.ended_at);
  assert.match(a.fail_plain, /stopped answering|not answered|lost/i); assert.match(a.fail_tech, /lease expired/);
  const task = one<any>(w.s.db, "SELECT * FROM tasks WHERE id='N-1'");
  assert.equal(task.stage, 'ready'); assert.equal(task.attempts_count, 0);
  const open = one<any>(w.s.db, 'SELECT * FROM phases WHERE ended_at IS NULL');
  assert.equal(open.phase, 'asleep'); assert.match(open.cause_plain, /Laptop has not answered/); assert.ok(open.cause_tech);
  assert.equal(one<any>(w.s.db, 'SELECT state FROM machines').state, 'asleep');
  // A late finish from the machine that came back is ignored, and the task is not moved twice.
  assert.equal(w.finish(build, BUILD_OK).ignored, true);
  assert.equal(one<any>(w.s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'ready');
  // The next claim starts attempt 2 and closes the asleep phase.
  const again = w.claim()!;
  assert.equal((again.payload as BuildPayload).attempt.n, 2);
  assert.equal(all(w.s.db, 'SELECT 1 FROM phases WHERE ended_at IS NULL').length, 1);
});

test('a second finish is ignored and changes nothing', (t) => {
  const w = world(); t.after(w.s.close);
  const build = w.claim()!;
  assert.equal(w.finish(build, BUILD_OK).ignored, false);
  const before = JSON.stringify(all(w.s.db, 'SELECT * FROM phases'));
  assert.equal(w.finish(build, BUILD_OK).ignored, true);
  assert.equal(w.finish(build, { outcome: 'error', files_changed: [] }).ignored, true);
  assert.equal(JSON.stringify(all(w.s.db, 'SELECT * FROM phases')), before);
  assert.equal(all(w.s.db, "SELECT 1 FROM jobs WHERE kind='checks'").length, 1, 'one checks job, not two');
});

test('a limit or an environment failure does not count; a question holds the task', (t) => {
  const w = world(); t.after(w.s.close);
  w.finish(w.claim()!, { outcome: 'limit', files_changed: [], limit: { window: 'five_hour', tech: 'limit' } });
  let task = one<any>(w.s.db, "SELECT * FROM tasks WHERE id='N-1'");
  assert.equal(task.stage, 'ready'); assert.equal(task.attempts_count, 0);
  assert.equal(one<any>(w.s.db, 'SELECT phase FROM phases WHERE ended_at IS NULL').phase, 'waiting_limit');
  w.c.tick(15 * 60_000); // a limit without a reset time holds the task for 15 minutes
  w.finish(w.claim()!, { outcome: 'env_failed', files_changed: [], detail: 'no space' });
  assert.equal(one<any>(w.s.db, "SELECT attempts_count FROM tasks WHERE id='N-1'").attempts_count, 0);
  w.c.tick(5 * 60_000); // a failure of the machine holds it for 5
  w.finish(w.claim()!, { outcome: 'needs_you', files_changed: [], question: 'Which one?' });
  task = one<any>(w.s.db, "SELECT * FROM tasks WHERE id='N-1'");
  assert.equal(task.stage, 'held');
  assert.equal(all(w.s.db, 'SELECT 1 FROM questions').length, 1);
  assert.deepEqual(all<any>(w.s.db, 'SELECT outcome, counted FROM attempts ORDER BY n').map((r) => ({ ...r })), [{ outcome: 'limit', counted: 0 }, { outcome: 'env_failed', counted: 0 }, { outcome: 'needs_you', counted: 0 }]);
});

test('the runner failing at a job is an environment failure, not a failed change', (t) => {
  const w = world(); t.after(w.s.close);
  const build = w.claim()!;
  finishWork(w.ctx, w.m.machine_id, build.id, { error: 'out of memory' });
  assert.equal(getJob(w.s.db, build.id)!.state, 'failed');
  const a = one<any>(w.s.db, 'SELECT * FROM attempts');
  assert.equal(a.outcome, 'env_failed'); assert.equal(a.counted, 0); assert.match(a.fail_tech, /out of memory/);
});

test('a conflict sends the task back solo, and counts', (t) => {
  const w = world(); t.after(w.s.close);
  w.finish(w.claim()!, BUILD_OK); w.finish(w.claim()!, { outcome: 'passed' });
  w.finish(w.claim()!, { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: '' } });
  w.finish(w.claim()!, { outcome: 'conflict', files: ['a.ts'], base: 'origin/main' });
  const task = one<any>(w.s.db, "SELECT * FROM tasks WHERE id='N-1'");
  assert.equal(task.stage, 'ready'); assert.equal(task.solo, 1); assert.equal(task.attempts_count, 1);
  assert.equal(one<any>(w.s.db, 'SELECT outcome FROM attempts').outcome, 'conflict');
});

test('a blocked review sends the task back with the findings kept', (t) => {
  const w = world(); t.after(w.s.close);
  w.finish(w.claim()!, BUILD_OK); w.finish(w.claim()!, { outcome: 'passed' });
  w.finish(w.claim()!, { outcome: 'ok', verdict: { pass: false, blocking: 1, findings: [{ severity: 'blocking', text: 'Deletes the user table' }], summary: 'Unsafe' } });
  assert.equal(one<any>(w.s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'ready');
  const next = w.claim()!.payload as BuildPayload;
  assert.match(next.last_failure ?? '', /Deletes the user table/);
});

test('a task whose files overlap one that is running waits, with the other task named; a free one goes first', (t) => {
  const w = world({ files: ['src/db.ts'], engineersMax: 3 }); t.after(w.s.close);
  addTask(w.s.db, 'N-2', 2, { files: ['src/db.ts'], priority: 'critical', title: 'Change the database' });
  addTask(w.s.db, 'N-3', 3, { files: ['web/app.tsx'], title: 'Change the page' });
  const first = w.claim()!; // N-2 is Critical and goes first
  assert.equal((first.payload as BuildPayload).task.id, 'N-2');
  const second = w.claim()!;
  assert.equal((second.payload as BuildPayload).task.id, 'N-3', 'N-1 overlaps N-2, so N-3 goes');
  assert.equal(w.claim(), null);
  const wait = one<any>(w.s.db, "SELECT * FROM phases WHERE task_id='N-1' AND ended_at IS NULL");
  assert.equal(wait.phase, 'waiting_overlap');
  assert.match(wait.cause_plain, /Change the database/); assert.match(wait.cause_tech, /N-2/);
  // Asking again does not write the same wait again.
  const before = all(w.s.db, "SELECT 1 FROM phases WHERE task_id='N-1'").length;
  w.claim(); assert.equal(all(w.s.db, "SELECT 1 FROM phases WHERE task_id='N-1'").length, before);
});

test('when every engineer is busy the waiting tasks say so; and a task waits for the tasks it depends on', (t) => {
  const w = world({ engineersMax: 1 }); t.after(w.s.close);
  addTask(w.s.db, 'N-2', 2, { files: ['x'] });
  w.claim();
  w.claim();
  assert.equal(one<any>(w.s.db, "SELECT phase FROM phases WHERE task_id='N-2' AND ended_at IS NULL").phase, 'waiting_slot');
  assert.match(one<any>(w.s.db, "SELECT cause_plain FROM phases WHERE task_id='N-2' AND ended_at IS NULL").cause_plain, /free engineer/);
  addTask(w.s.db, 'N-4', 4, { files: ['y'] });
  w.s.db.prepare("INSERT INTO task_deps (task_id, dep_id) VALUES ('N-4','N-2')").run();
  w.s.db.prepare("UPDATE loops SET engineers_max=5").run();
  w.claim();
  assert.equal(one<any>(w.s.db, "SELECT phase FROM phases WHERE task_id='N-4' AND ended_at IS NULL").phase, 'waiting_deps');
});

test('the loop must be running, the machine must be the project\'s, and the slots must be free', (t) => {
  const w = world(); t.after(w.s.close);
  assert.equal(claimWork(w.ctx, w.m.machine_id, { free_engineer_slots: 0, free_test_slots: 1 }), null, 'no engineer free');
  w.s.db.prepare("UPDATE loops SET state='stopped'").run();
  assert.equal(w.claim(), null, 'a stopped loop starts nothing new');
  w.s.db.prepare("UPDATE loops SET state='running'").run();
  const other = joinMachine(w.s.db, 'Other');
  assert.equal(claimWork(w.ctx, other.machine_id, slots), null, 'another machine gets nothing from a project pinned elsewhere');
  assert.equal(w.claim()?.payload.kind, 'build');
});

test('only one test run at a time per machine (test_slots), and the checks queue goes Critical first', (t) => {
  const w = world({ engineersMax: 3 }); t.after(w.s.close);
  addTask(w.s.db, 'N-2', 2, { priority: 'critical', files: ['a'] });
  addTask(w.s.db, 'N-3', 3, { files: ['b'] });
  const b2 = w.claim()!, b1 = w.claim()!, b3 = w.claim()!;
  assert.deepEqual([b2, b1, b3].map((j) => (j.payload as BuildPayload).task.id), ['N-2', 'N-1', 'N-3']);
  w.finish(b1, BUILD_OK); w.finish(b3, BUILD_OK); w.finish(b2, BUILD_OK);
  const first = w.claim()!; assert.equal((first.payload as ChecksPayload).task.id, 'N-2', 'Critical goes first');
  assert.equal(w.claim(), null, 'the one test slot is taken');
  w.finish(first, { outcome: 'passed' });
  const second = w.claim()!;
  assert.equal(second.payload.kind === 'review' || second.payload.kind === 'checks', true);
});

test('the log of what happens never holds a join code or token', (t) => {
  const w = world(); t.after(w.s.close);
  const dump = JSON.stringify([all(w.s.db, 'SELECT * FROM settings'), all(w.s.db, 'SELECT * FROM api_tokens')]);
  assert.doesNotMatch(dump, /vmr_[A-Za-z0-9_-]{20,}|vmj_[A-Za-z0-9_-]{20,}/);
});
