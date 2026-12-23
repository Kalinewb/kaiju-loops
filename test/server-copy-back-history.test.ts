// What a task's history says after a safety copy is put back: that a copy was put back, never that a computer stopped
// answering. A lease that really runs out still says so.
import test from 'node:test';
import assert from 'node:assert/strict';
import { safetyCopy } from '../server/backup.ts';
import { putCopyBack } from '../server/copy-back.ts';
import { applyEvent, inTransaction } from '../server/engine/apply.ts';
import { claimWork } from '../server/engine/claim.ts';
import { expireLeases } from '../server/engine/leases.ts';
import type { FlowEvent } from '../shared/flow.ts';
import { words } from '../shared/words.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const BUILT: FlowEvent = { type: 'build_done', result: { outcome: 'ok', head_sha: 'a'.repeat(40), base_sha: 'b'.repeat(40), files_changed: ['built.txt'] } };
const TESTED: FlowEvent = { type: 'checks_done', result: { outcome: 'passed' } };
const REVIEWED: FlowEvent = { type: 'review_done', result: { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: 'fine' } } };

/** One task merging, one in review, one in tests and one being built, each on the same computer. */
const PROGRESS: Record<string, FlowEvent[]> = { 'N-1': [BUILT, TESTED, REVIEWED], 'N-2': [BUILT, TESTED], 'N-3': [BUILT], 'N-4': [] };
const IDS = Object.keys(PROGRESS);

const UNTRUE = /stopped answering|lease expired|has not answered|no heartbeat/i;
const RESTORED_PLAIN = 'A safety copy was put back while this was unfinished, so this try ended. It does not count against the task, which starts again when its loop runs.';
const restoredTech = (job: string) => `ended by a restore: the safety copy held an unfinished job (${job}): attempt not counted`;

function world(t: { after(fn: () => void): void }, progress = PROGRESS) {
  const s = setup();
  t.after(s.close);
  const c = clock();
  const ctx = makeCtx(s.db, c, s.dir);
  const m = joinMachine(s.db, 'Laptop', c.now);
  seedProject(s.db, m.machine_id, { engineersMax: 4, files: ['N-1/**'] });
  s.db.exec('UPDATE machines SET engineer_slots=4');
  s.db.exec("UPDATE loops SET goal='full'");
  const ids = Object.keys(progress);
  for (const [i, id] of ids.entries()) if (i) addTask(s.db, id, i + 1, { files: [`${id}/**`] });
  for (const _ of ids) assert.equal(claimWork(ctx, m.machine_id, { free_engineer_slots: 4, free_test_slots: 0 })?.payload.kind, 'build');
  for (const [id, events] of Object.entries(progress)) {
    const attempt = one<{ id: string }>(s.db, 'SELECT id FROM attempts WHERE task_id=? AND ended_at IS NULL', id);
    for (const e of events) {
      s.db.prepare("UPDATE jobs SET state='done', lease_until=NULL WHERE task_id=? AND state IN ('queued','leased')").run(id);
      assert.ok(inTransaction(ctx, (ob) => applyEvent(ctx, ob, id, e, attempt.id)), `${e.type} fits ${id}`);
    }
  }
  s.db.prepare("UPDATE machines SET state='running', last_seen_at=?").run(c.now);
  return { ...s, ctx, clock: c, machine: m.machine_id };
}
type World = ReturnType<typeof world>;

/** The unfinished job of each task, by task. */
const jobsOf = (w: World) => Object.fromEntries(all<{ task_id: string; id: string }>(w.db, "SELECT task_id, id FROM jobs WHERE state IN ('queued','leased')").map((j) => [j.task_id, j.id]));

/** What `stopWork` in server/copy-back.ts leaves of these tasks' jobs when the server stops right after it. */
function endByHand(w: World, ids = IDS) {
  for (const id of ids) {
    w.db.prepare("UPDATE jobs SET state='leased', lease_until=0 WHERE task_id=? AND state IN ('queued','leased')").run(id);
    w.db.prepare("UPDATE tasks SET stage='building' WHERE id=? AND stage='review'").run(id);
  }
}

const attemptOf = (w: World, id: string) => ({ ...one<{ outcome: string; counted: number; fail_code: string; fail_tech: string; fail_plain: string }>(w.db, 'SELECT outcome, counted, fail_code, fail_tech, fail_plain FROM attempts WHERE task_id=?', id) });
const waitOf = (w: World, id: string) => ({ ...one<{ phase: string; cause_code: string; cause_tech: string; cause_plain: string }>(w.db, 'SELECT phase, cause_code, cause_tech, cause_plain FROM phases WHERE task_id=? AND ended_at IS NULL', id) });
const stageOf = (w: World, id: string) => one<{ stage: string }>(w.db, 'SELECT stage FROM tasks WHERE id=?', id).stage;
const historyOf = (w: World, id: string) => all<{ actor_kind: string; kind: string; text_code: string; text_tech: string; text_plain: string }>(w.db,
  'SELECT actor_kind, kind, text_code, text_tech, text_plain FROM events WHERE task_id=? ORDER BY rowid', id).map((e) => ({ ...e }));
const machineState = (w: World, id = w.machine) => one<{ state: string }>(w.db, 'SELECT state FROM machines WHERE id=?', id).state;

/** Every task was ended by the restore: said truly everywhere, not counted, and waiting for its turn. */
function assertRestored(w: World, jobs: Record<string, string>, ids = IDS) {
  const wait = words('waiting_start');
  for (const id of ids) {
    const tech = restoredTech(jobs[id]!);
    assert.deepEqual(attemptOf(w, id), { outcome: 'lost', counted: 0, fail_code: 'lost', fail_tech: tech, fail_plain: RESTORED_PLAIN }, id);
    assert.deepEqual(historyOf(w, id).at(-1), { actor_kind: 'system', kind: 'moved', text_code: 'lost', text_tech: tech, text_plain: RESTORED_PLAIN }, id);
    assert.equal(stageOf(w, id), 'ready', id);
    assert.deepEqual(waitOf(w, id), { phase: 'waiting_start', cause_code: 'waiting_start', cause_tech: wait.tech, cause_plain: wait.plain }, id);
    assert.equal(one<{ attempts_count: number }>(w.db, 'SELECT attempts_count FROM tasks WHERE id=?', id).attempts_count, 0, id);
    assert.doesNotMatch(JSON.stringify([attemptOf(w, id), historyOf(w, id), waitOf(w, id)]), UNTRUE, id);
  }
}

test('after a copy is put back, the history and the waits say so, and the computer is as before', (t) => {
  const w = world(t);
  assert.deepEqual(IDS.map((id) => stageOf(w, id)), ['merging', 'review', 'tests', 'building']);
  const jobs = jobsOf(w);
  const file = safetyCopy(w.db, w.dir);
  w.db.exec("UPDATE jobs SET state='lost'"); // since then nothing is on a computer

  putCopyBack(w.ctx, file);

  assertRestored(w, jobs);
  assert.equal(machineState(w), 'running');
});

test('when the server stops after the rows are taken, the ordinary sweep says the same', (t) => {
  const w = world(t);
  const jobs = jobsOf(w);
  endByHand(w);

  assert.equal(expireLeases(w.ctx).length, IDS.length);

  assertRestored(w, jobs);
  assert.equal(machineState(w), 'running');
});

test('a computer that has really been quiet for a whole lease becomes asleep, and the task still says a copy was put back', (t) => {
  const w = world(t, { 'N-1': [] });
  const jobs = jobsOf(w);
  endByHand(w, ['N-1']);
  w.clock.tick(w.ctx.leaseMs + 1);

  expireLeases(w.ctx);

  assert.equal(machineState(w), 'asleep');
  assertRestored(w, jobs, ['N-1']);
});

test('a lease that really ran out keeps the old words, also in the same sweep as a job a restore ended', (t) => {
  const w = world(t, { 'N-1': [], 'N-2': [] });
  const jobs = jobsOf(w);
  const other = joinMachine(w.db, 'Desktop', w.clock.now).machine_id;
  w.db.prepare("UPDATE machines SET state='running', last_seen_at=? WHERE id=?").run(w.clock.now, other);
  w.db.prepare('UPDATE jobs SET machine_id=? WHERE id=?').run(other, jobs['N-2']!);
  endByHand(w, ['N-2']);
  w.db.prepare('UPDATE jobs SET lease_until=? WHERE id=?').run(w.clock.now - 1, jobs['N-1']!);

  assert.equal(expireLeases(w.ctx).length, 2);

  const lost = attemptOf(w, 'N-1');
  assert.equal(lost.fail_tech, `lease expired on ${w.machine} (${jobs['N-1']}): attempt not counted`);
  assert.equal(lost.fail_plain, 'Laptop stopped answering while this was being built, so the work was lost. It does not count against the task, and it starts again.');
  assert.equal(waitOf(w, 'N-1').phase, 'asleep');
  assert.equal(waitOf(w, 'N-1').cause_code, 'asleep');
  assert.equal(machineState(w), 'asleep');
  assertRestored(w, jobs, ['N-2']);
  assert.equal(machineState(w, other), 'running');
});

test('a review ended by a restore waits for the reviewer, however often a review has failed before', (t) => {
  const w = world(t, { 'N-1': [BUILT, TESTED] });
  const attempt = one<{ id: string }>(w.db, 'SELECT id FROM attempts');
  // More unfinished review runs than a review gets: one more would end the attempt and blame the computer.
  const old = w.db.prepare("INSERT INTO jobs (id, kind, task_id, attempt_id, project_id, state, created_at) VALUES (?, 'review', 'N-1', ?, 'p1', 'lost', 1)");
  for (let i = 0; i < 5; i++) old.run(`old-${i}`, attempt.id);
  w.db.prepare("UPDATE jobs SET state='leased', lease_until=0 WHERE task_id='N-1' AND state='queued'").run();

  expireLeases(w.ctx);

  assert.equal(stageOf(w, 'N-1'), 'review');
  assert.deepEqual({ ...one<object>(w.db, 'SELECT ended_at, outcome FROM attempts') }, { ended_at: null, outcome: null });
  const wait = words('waiting_review');
  assert.deepEqual(waitOf(w, 'N-1'), { phase: 'waiting_review', cause_code: 'waiting_review', cause_tech: wait.tech, cause_plain: wait.plain });
  const line = historyOf(w, 'N-1').at(-1)!;
  assert.equal(line.text_code, 'review_retry');
  assert.match(line.text_tech, /a safety copy was put back/);
  assert.ok(line.text_plain);
  assert.doesNotMatch(JSON.stringify(historyOf(w, 'N-1')), UNTRUE);
  assert.deepEqual(all(w.db, "SELECT kind FROM jobs WHERE state='queued'").map((j) => ({ ...(j as object) })), [{ kind: 'review' }]);
  assert.equal(machineState(w), 'running');
});

test('the words of a job ended by a restore are whole sentences, also without its id', () => {
  assert.deepEqual(words('lost', { restored: true }), {
    code: 'lost', tech: 'ended by a restore: the safety copy held an unfinished job: attempt not counted', plain: RESTORED_PLAIN,
  });
  assert.equal(words('lost', { restored: true, lease: 'j-1', machine: 'm-1', machineName: 'Laptop' }).tech, restoredTech('j-1'));
  assert.deepEqual(words('lost'), {
    code: 'lost', tech: 'lease expired: attempt not counted',
    plain: 'The computer stopped answering while this was being built, so the work was lost. It does not count against the task, and it starts again.',
  });
});
