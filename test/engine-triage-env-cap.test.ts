// After three failures of the machine in a row the product manager's triage of a task stops and says so, instead of being
// tried every 5 minutes for ever. The clock is fixed and moved past each rest, so what happens over time is exact.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { LIMIT_FALLBACK_MS } from '../server/engine/hold.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { finishWork } from '../server/engine/report.ts';
import { TRIAGE_MAX_REFUSED, machineFailedInRow, refusedInRow } from '../server/engine/triage.ts';
import { ENV_FAILED_CAP } from '../shared/flow.ts';
import type { ClaimedJob, FinishRequest, RoleJobResult } from '../shared/runner-api.ts';
import { isWordCode, words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };
const MINUTE = 60_000;
/** Longer than the 5 minutes after a failure of the machine. */
const REST = 5 * MINUTE;
const ANSWER = {
  decision: 'now', size: 'M', risk: 'medium', priority: 'high',
  priority_reason: 'It serves the first goal.',
  checks: [{ cmd: 'node --test test/battery.test.ts', expect: 'exit0' }],
  files: ['web/src/battery.tsx', 'test/battery.test.ts'],
};
const ok = (answer: unknown): { result: RoleJobResult } => ({ result: { outcome: 'ok', answer } });
const ENV: FinishRequest = { result: { outcome: 'env_failed', detail: 'No provider is set for this work.' } };
const LIMIT: FinishRequest = { result: { outcome: 'limit', limit: { window: 'five_hour', tech: 'five_hour limit' }, detail: 'limit' } };

/** A running loop on one machine, with one task in triage (N-2) and nothing else to hand out. */
function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, {});
  s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  addTask(s.db, 'N-2', 2, { stage: 'triage', title: 'Show the battery', body: 'The bar should show the battery.', checks: [], files: [] });
  c.tick(5000);
  const claim = (): ClaimedJob | null => claimWork(ctx, m.machine_id, SLOTS);
  const finish = (job: { id: string }, body: FinishRequest) => finishWork(ctx, m.machine_id, job.id, body);
  const task = () => one<any>(s.db, "SELECT * FROM tasks WHERE id='N-2'");
  const openPhase = () => all<any>(s.db, "SELECT * FROM phases WHERE task_id='N-2' AND ended_at IS NULL");
  const roleJobs = () => all<any>(s.db, "SELECT * FROM jobs WHERE kind='role' ORDER BY created_at, rowid");
  /** Claims the one triage job and finishes it with `body`, then rests as long as a failure of the machine asks. */
  const round = (body: FinishRequest) => {
    const job = claim(); assert.ok(job, 'a triage job was handed out');
    finish(job, body);
    return job;
  };
  /** The owner changes the task: its updated_at moves. */
  const edit = () => { c.tick(MINUTE); s.db.prepare("UPDATE tasks SET body=?, updated_at=? WHERE id='N-2'").run('The bar should show the battery, in percent.', c.now); };
  const row = () => machineFailedInRow(s.db, 'N-2');
  return { s, c, ctx, m, claim, finish, task, openPhase, roleJobs, round, edit, row };
}
type W = ReturnType<typeof world>;
/** Two failures of the machine, with the rest after each. */
function failTwice(w: W) { w.round(ENV); w.c.tick(REST); w.round({ error: 'The disk is full.' }); w.c.tick(REST); }

test('two failures of the machine still retry after the rest and show the wait for it', (t) => {
  const w = world(); t.after(w.s.close);
  w.round(ENV);
  assert.equal(w.row(), 1);
  assert.equal(w.claim(), null, 'not at once');
  assert.equal(w.openPhase()[0].cause_code, 'waiting_retry');
  w.c.tick(REST - 1000);
  assert.equal(w.claim(), null, 'not before the 5 minutes are over');
  w.c.tick(1000);

  w.round({ error: 'The disk is full.' });
  assert.equal(w.row(), ENV_FAILED_CAP - 1);
  const open = w.openPhase();
  assert.equal(open.length, 1);
  assert.equal(open[0].phase, 'waiting_start');
  assert.equal(open[0].cause_code, 'waiting_retry');
  assert.ok(open[0].cause_tech.length > 0 && open[0].cause_plain.length > 0);
  w.c.tick(REST);
  assert.ok(w.claim(), 'the third try is made');
  assert.equal(w.roleJobs().length, 3);
  assert.equal(refusedInRow(w.s.db, 'N-2'), 0, 'a failure of the machine is still not a refused answer');
});

test('the third failure of the machine stops it: no more jobs however long the clock moves, and the wait says why', (t) => {
  const w = world(); t.after(w.s.close);
  failTwice(w);
  w.round(ENV);
  assert.equal(w.row(), ENV_FAILED_CAP);
  const open = w.openPhase();
  assert.equal(open.length, 1, 'one open wait');
  assert.equal(open[0].phase, 'waiting_start');
  assert.equal(open[0].cause_code, 'triage_machine_stopped');
  assert.match(open[0].cause_tech, /3 environment failures/);
  assert.match(open[0].cause_tech, /No provider is set/);
  assert.match(open[0].cause_plain, /3 times in a row/);
  assert.match(open[0].cause_plain, /stopped trying/);
  assert.match(open[0].cause_plain, /"Assigned to"/);
  assert.match(open[0].cause_plain, /"Give a hint"/);
  assert.equal(open[0].cause_plain_by, 'template');
  assert.equal(w.task().stage, 'triage');

  assert.equal(w.claim(), null, 'not at once');
  w.c.tick(REST);
  assert.equal(w.claim(), null, 'not after the rest');
  w.c.tick(24 * 60 * MINUTE);
  assert.equal(w.claim(), null, 'time does not change that');
  assert.equal(w.roleJobs().length, 3);
  assert.equal(w.openPhase()[0].cause_code, 'triage_machine_stopped');
});

test('a job the runner could not run at all counts as a failure of the machine, and says which one failed last', (t) => {
  const w = world(); t.after(w.s.close);
  w.round({ error: 'The disk is full.' }); w.c.tick(REST);
  w.round(ENV); w.c.tick(REST);
  w.round({ error: 'The machine ran out of space.' });
  assert.equal(w.row(), 3);
  assert.equal(w.openPhase()[0].cause_code, 'triage_machine_stopped');
  assert.match(w.openPhase()[0].cause_tech, /ran out of space/);
  assert.equal(w.claim(), null);
});

test('a usage limit between failures neither adds to the three nor ends them', (t) => {
  const w = world(); t.after(w.s.close);
  w.round(ENV); w.c.tick(REST);
  w.round(LIMIT); w.c.tick(LIMIT_FALLBACK_MS);
  assert.equal(w.row(), 1, 'the limit is not a failure of the machine');
  w.round(ENV); w.c.tick(LIMIT_FALLBACK_MS);
  assert.equal(w.row(), 2);
  assert.ok(w.claim(), 'still tried: two failures and a limit are not three');
  assert.equal(w.roleJobs().length, 4);
  const open = w.openPhase();
  assert.equal(open.length, 0, 'the wait ends when the next try starts');

  // A limit does not end the row either: the third failure after it still stops the task.
  const j = w.roleJobs().at(-1)!;
  w.finish({ id: j.id }, ENV);
  assert.equal(w.row(), 3);
  assert.equal(w.openPhase()[0].cause_code, 'triage_machine_stopped');
  w.c.tick(60 * MINUTE);
  assert.equal(w.claim(), null);
});

test('a lost lease neither adds to the row nor ends it', (t) => {
  const w = world(); t.after(w.s.close);
  w.round(ENV); w.c.tick(REST);
  const lost = w.claim(); assert.ok(lost);
  w.c.tick(w.ctx.leaseMs + 1000);
  assert.equal(expireLeases(w.ctx).length, 1);
  assert.equal(w.row(), 1);
  w.round(ENV);
  assert.equal(w.row(), 2, 'the lost job lies between the two failures and does not end the row');
  w.c.tick(REST);
  assert.ok(w.claim(), 'two failures and a lost lease are not three');
});

test('a usable answer, or a refused one, between failures ends the row', (t) => {
  const usable = world(); t.after(usable.s.close);
  failTwice(usable);
  usable.round({ result: { outcome: 'ok', answer: { ...ANSWER, checks: [] } } }); // refused: "now" with nothing to test it by
  assert.equal(usable.row(), 0, 'a refused answer ends the row');
  assert.equal(refusedInRow(usable.s.db, 'N-2'), 1);
  assert.equal(usable.openPhase()[0].cause_code, 'waiting_triage');
  usable.c.tick(REST);
  usable.round(ENV); usable.c.tick(REST);
  usable.round(ENV); usable.c.tick(REST);
  assert.equal(usable.row(), 2);
  assert.ok(usable.claim(), 'two failures after the answer are not three');

  const unusable = world(); t.after(unusable.s.close);
  failTwice(unusable);
  unusable.round({ result: { outcome: 'error', detail: 'No data came back.' } });
  assert.equal(unusable.row(), 0, 'an answer that cannot be used ends the row too');
  assert.equal(unusable.openPhase()[0].cause_code, 'waiting_triage');
  unusable.c.tick(REST);
  unusable.round(ENV);
  assert.equal(unusable.row(), 1);
  assert.equal(TRIAGE_MAX_REFUSED, 3);

  const good = world(); t.after(good.s.close);
  failTwice(good);
  good.round(ok(ANSWER));
  assert.equal(good.task().stage, 'ready', 'the answer was used');
  assert.equal(good.row(), 0);
});

test('editing the task lets the product manager try again, with the count started from nothing', (t) => {
  const w = world(); t.after(w.s.close);
  failTwice(w);
  w.round(ENV);
  assert.equal(w.claim(), null);
  assert.equal(w.openPhase()[0].cause_code, 'triage_machine_stopped');

  w.edit();
  assert.equal(w.row(), 0, 'the three failures were before the change');
  w.c.tick(REST); // the rest after the last failure still holds the task for its 5 minutes
  const again = w.claim(); assert.ok(again, 'triage runs again');
  assert.equal(w.roleJobs().length, 4);
  assert.equal(w.openPhase().length, 0, 'the wait ends when the next try starts');
  w.finish(again, ok(ANSWER));
  assert.equal(w.task().stage, 'ready');

  // And a stopped task that fails again after the change takes three new failures to stop.
  const x = world(); t.after(x.s.close);
  failTwice(x); x.round(ENV);
  x.edit(); x.c.tick(REST);
  x.round(ENV); x.c.tick(REST);
  assert.equal(x.row(), 1);
  x.round(ENV); x.c.tick(REST);
  assert.ok(x.claim(), 'two new failures retry');
});

test('only the stopped task is left out: the next task in triage is still offered', (t) => {
  const w = world(); t.after(w.s.close);
  addTask(w.s.db, 'N-3', 3, { stage: 'triage', title: 'Another idea', checks: [], files: [] });
  w.s.db.prepare("UPDATE tasks SET created_at=? WHERE id='N-3'").run(w.c.now + 1);
  w.s.db.prepare("UPDATE tasks SET created_at=? WHERE id='N-2'").run(w.c.now);
  failTwice(w); w.round(ENV);
  assert.equal(w.roleJobs().filter((j) => j.task_id === 'N-2').length, 3);
  w.c.tick(REST);
  const next = w.claim(); assert.ok(next);
  assert.equal(w.roleJobs().at(-1)!.task_id, 'N-3', 'the stopped task is passed over');
});

test('the stop has a code with both wordings', () => {
  assert.ok(isWordCode('triage_machine_stopped'));
  const text = words('triage_machine_stopped', { n: 3, last: 'No provider is set for this work.' });
  assert.match(text.tech, /3 environment failures in a row/);
  assert.match(text.plain, /3 times in a row/);
  assert.doesNotMatch(text.plain, /No provider|N-2|npm|\//);
  assert.ok(words('triage_machine_stopped', {}).plain.length > 0, 'a plain text exists without the count');
});
