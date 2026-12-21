// After three failures of the machine in a row the product manager's split of a task stops and says so, instead of being
// tried every 5 minutes for ever. Same rules as the triage and build caps. The clock is fixed and moved past each rest.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { LIMIT_FALLBACK_MS } from '../server/engine/hold.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { finishWork } from '../server/engine/report.ts';
import { splitMachineFailedInRow } from '../server/engine/split.ts';
import { ENV_FAILED_CAP } from '../shared/flow.ts';
import type { BuildPayload, ClaimedJob, FinishRequest, JobResult, RolePayload } from '../shared/runner-api.ts';
import { WORD_CODES, isWordCode, words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };
const MINUTE = 60_000;
/** Longer than the 5 minutes after a failure of the machine. */
const REST = 5 * MINUTE;
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] };
const CHECKS_FAILED: JobResult = { outcome: 'failed', failed: { cmd: 'npm test', exit: 1, output_tail: '' } };
const ENV: FinishRequest = { result: { outcome: 'env_failed', detail: 'No provider is set for this work.' } };
const LIMIT: FinishRequest = { result: { outcome: 'limit', limit: { window: 'five_hour', tech: 'five_hour limit' }, detail: 'limit' } };
const child = (over: Record<string, unknown> = {}) => ({
  title: 'Add the battery reading', body: 'Read the level.', checks: [{ cmd: 'node --test test/a.test.ts', expect: 'exit0' }], files: ['server/a/*'], ...over,
});
const answer = (children: unknown) => ({ can_split: true, reason: 'Two areas.', children });
const USABLE: FinishRequest = { result: { outcome: 'ok', answer: answer([child(), child({ title: 'Show it in the bar', body: 'Draw it.', files: ['web/*'] })]) } };
const REFUSED: FinishRequest = { result: { outcome: 'ok', answer: answer([child()]) } }; // one part is not a split

const must = (job: ClaimedJob | null): ClaimedJob => { assert.ok(job, 'a job was handed out'); return job; };

/** A running loop with a product manager person and one task, N-1, whose three tries are used up: it waits for its split. */
function world(opts: { second?: boolean } = {}) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, m.machine_id, { maxAttempts: 3, engineersMax: 3, files: ['server/*', 'web/*'] });
  s.db.prepare("UPDATE tasks SET priority='high', title='Show the battery', body='The bar should show the battery.' WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-strong', tier: 'strong', label: 'S' }]), c.now);
  s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, model_tier, effort, working) VALUES ('pm1','p1','pm','Product manager','v1','strong','high',1)").run();
  c.tick(5000);
  const claim = () => claimWork(ctx, m.machine_id, SLOTS);
  const finish = (job: { id: string }, body: FinishRequest | JobResult) => finishWork(ctx, m.machine_id, job.id, ('result' in body || 'error' in body ? body : { result: body }) as FinishRequest);
  const task = (id = 'N-1') => one<any>(s.db, 'SELECT * FROM tasks WHERE id=?', id);
  const openPhase = (id = 'N-1') => all<any>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', id);
  const roleJobs = (id = 'N-1') => all<any>(s.db, "SELECT * FROM jobs WHERE kind='role' AND task_id=? ORDER BY created_at, rowid", id);
  const questions = () => all<any>(s.db, 'SELECT * FROM questions');
  for (let i = 0; i < 3; i++) {
    finish(must(claim()), BUILD_OK);
    finish(must(claim()), CHECKS_FAILED);
  }
  assert.equal(task().stage, 'held');
  assert.equal(openPhase()[0].cause_code, 'split_waiting');
  /** Claims the split job of N-1 and finishes it with `body`. */
  const round = (body: FinishRequest) => {
    const job = must(claim());
    assert.equal(job.payload.kind, 'role'); assert.equal((job.payload as RolePayload).role_name, 'split');
    assert.equal((job.payload as RolePayload).task.id, 'N-1');
    finish(job, body);
    return job;
  };
  const row = () => splitMachineFailedInRow(s.db, 'N-1');
  return { s, c, ctx, m, claim, finish, task, openPhase, roleJobs, questions, round, row, opts };
}
type W = ReturnType<typeof world>;
function failTwice(w: W) { w.round(ENV); w.c.tick(REST); w.round({ error: 'The disk is full.' }); w.c.tick(REST); }

test('two failures of the machine each show waiting_retry, and the split is offered again after the rest', (t) => {
  const w = world(); t.after(w.s.close);
  w.round(ENV);
  assert.equal(w.row(), 1);
  assert.equal(w.openPhase()[0].cause_code, 'waiting_retry');
  assert.equal(w.claim(), null, 'not at once');
  w.c.tick(REST);
  w.round({ error: 'The disk is full.' });
  assert.equal(w.row(), ENV_FAILED_CAP - 1);
  const open = w.openPhase();
  assert.equal(open.length, 1);
  assert.equal(open[0].cause_code, 'waiting_retry');
  assert.ok(open[0].cause_tech.length > 0 && open[0].cause_plain.length > 0);
  w.c.tick(REST);
  assert.ok(w.claim(), 'the third try is made');
  assert.equal(w.roleJobs().length, 3);
});

test('the third failure stops the split: never offered again, a recorded cause, and one question', (t) => {
  const w = world(); t.after(w.s.close);
  failTwice(w);
  w.round(ENV);
  assert.equal(w.row(), ENV_FAILED_CAP);
  const open = w.openPhase();
  assert.equal(open.length, 1, 'one open wait');
  assert.equal(open[0].phase, 'held');
  assert.equal(open[0].cause_code, 'split_machine_stopped');
  assert.match(open[0].cause_plain, /3 times in a row/);
  assert.match(open[0].cause_plain, /stopped trying/);
  assert.match(open[0].cause_plain, /drop/);
  assert.match(open[0].cause_plain, /change it/);
  assert.ok(open[0].cause_tech.length > 0 && open[0].cause_tech !== open[0].cause_plain);
  assert.equal(w.task().stage, 'held');
  assert.equal(w.questions().filter((q: any) => q.state === 'open').length, 1, 'the owner is asked exactly one question');
  assert.equal(all(w.s.db, "SELECT 1 FROM events WHERE kind='question'").length, 1);

  assert.equal(w.claim(), null, 'not at once');
  w.c.tick(REST);
  assert.equal(w.claim(), null, 'not after the rest');
  w.c.tick(24 * 60 * MINUTE);
  assert.equal(w.claim(), null, 'time does not change that');
  assert.equal(w.roleJobs().length, 3);
  assert.equal(w.openPhase()[0].cause_code, 'split_machine_stopped');
});

test('a job that failed outright counts as a failure of the machine, as an env_failed end does', (t) => {
  const w = world(); t.after(w.s.close);
  w.round({ error: 'The disk is full.' }); w.c.tick(REST);
  w.round(ENV); w.c.tick(REST);
  w.round({ error: 'The machine ran out of space.' });
  assert.equal(w.row(), 3);
  assert.equal(w.openPhase()[0].cause_code, 'split_machine_stopped');
  assert.equal(w.claim(), null);
});

test('a usage limit between failures neither adds to the three nor ends them', (t) => {
  const w = world(); t.after(w.s.close);
  w.round(ENV); w.c.tick(REST);
  w.round(LIMIT); w.c.tick(LIMIT_FALLBACK_MS);
  assert.equal(w.row(), 1, 'the limit is not a failure of the machine');
  assert.equal(w.openPhase()[0].cause_code, 'waiting_limit');
  w.round(ENV); w.c.tick(LIMIT_FALLBACK_MS);
  assert.equal(w.row(), 2);
  assert.equal(w.openPhase()[0].cause_code, 'waiting_retry', 'two failures and a limit are not three');
  const third = must(w.claim());
  assert.equal(w.roleJobs().length, 4);
  w.finish(third, ENV);
  assert.equal(w.row(), 3, 'the limit does not end the row either');
  assert.equal(w.openPhase()[0].cause_code, 'split_machine_stopped');
  w.c.tick(60 * MINUTE);
  assert.equal(w.claim(), null);
});

test('a lost lease neither adds to the row nor ends it', (t) => {
  const w = world(); t.after(w.s.close);
  w.round(ENV); w.c.tick(REST);
  must(w.claim());
  w.c.tick(w.ctx.leaseMs + 1000);
  assert.equal(expireLeases(w.ctx).length, 1);
  assert.equal(w.row(), 1);
  w.c.tick(REST);
  w.round(ENV);
  assert.equal(w.row(), 2, 'the lost job lies between the two failures and does not end the row');
  assert.equal(w.openPhase()[0].cause_code, 'waiting_retry');
  w.c.tick(REST);
  assert.ok(w.claim(), 'two failures and a lost lease are not three');
});

test('a usable answer, or a refused one, after failures ends the row', (t) => {
  const usable = world(); t.after(usable.s.close);
  failTwice(usable);
  usable.round(USABLE);
  assert.equal(all(usable.s.db, "SELECT 1 FROM tasks WHERE parent_id='N-1'").length, 2, 'the answer was used');
  assert.equal(usable.row(), 0, 'a usable answer ends the row');

  const refused = world(); t.after(refused.s.close);
  failTwice(refused);
  refused.round(REFUSED);
  assert.equal(refused.questions().length, 1, 'the answer was refused and the owner is asked');
  assert.equal(refused.row(), 0, 'a refused answer ends the row');

  // A usable answer in the middle of the row: the failures before it are not counted with the ones after it.
  const mid = world(); t.after(mid.s.close);
  mid.round(ENV);
  mid.s.db.prepare("UPDATE jobs SET state='done', result=?, ended_at=? WHERE id=?").run(JSON.stringify({ outcome: 'ok', answer: USABLE }), mid.c.now, mid.roleJobs()[0].id);
  mid.s.db.prepare("INSERT INTO jobs (id, kind, task_id, project_id, machine_id, priority, payload, state, created_at, ended_at, result) SELECT 'j-env2', kind, task_id, project_id, machine_id, priority, payload, 'done', created_at + 1, created_at + 1, ? FROM jobs WHERE id=?")
    .run(JSON.stringify({ outcome: 'env_failed' }), mid.roleJobs()[0].id);
  assert.equal(mid.row(), 1, 'only the failure newer than the usable answer counts');
});

test('the stopped task keeps its stage, and the split of another task of the project is still offered', (t) => {
  const w = world(); t.after(w.s.close);
  failTwice(w); w.round(ENV);
  assert.equal(w.claim(), null);
  assert.equal(w.task().stage, 'held');

  addTask(w.s.db, 'N-2', 2, { stage: 'held', title: 'Another idea', checks: [], files: [] });
  w.s.db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_tech, cause_plain, cause_plain_by, started_at) VALUES ('ph-n2','N-2','p1','held','split_waiting','t','The product manager is splitting it.','template',?)").run(w.c.now);
  const job = must(w.claim());
  assert.equal(job.payload.kind, 'role');
  assert.equal((job.payload as RolePayload).task.id, 'N-2', 'the stopped task is passed over');
  assert.equal(w.task().stage, 'held');
  assert.equal(w.openPhase()[0].cause_code, 'split_machine_stopped');
});

test('the stop has a code with both wordings, in the plain words the product uses', () => {
  assert.ok(isWordCode('split_machine_stopped'));
  assert.ok((WORD_CODES as readonly string[]).includes('split_machine_stopped'));
  const text = words('split_machine_stopped', { n: 3 });
  assert.match(text.tech, /3 environment failures in a row/);
  assert.match(text.plain, /3 times in a row/);
  assert.doesNotMatch(text.plain, /\b[A-Z]{1,3}-\d+\b|\bnpm\b|\bgit\b|\bsha\b|\brunner\b|\blease\b|claude|sonnet|opus|[`{}$<>]|[A-Za-z0-9_.]\/[A-Za-z0-9_.]/i);
  assert.ok(words('split_machine_stopped', {}).plain.length > 0, 'a plain text exists without the count');
});
