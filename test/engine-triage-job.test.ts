// Triage runs: a task in triage is given to the product manager as a job, and the answer shapes it. The server's half is
// driven directly with a fixed clock; the runner's half runs over HTTP with a provider that cannot edit, on a scratch repository.
import test from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { claimWork } from '../server/engine/claim.ts';
import { LIMIT_FALLBACK_MS } from '../server/engine/hold.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { createJob } from '../server/engine/jobs.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { finishWork, storeEvents } from '../server/engine/report.ts';
import { PM_SCHEMA, buildTriagePrompt } from '../server/engine/roles/pm.ts';
import { TRIAGE_MAX_REFUSED, refusedInRow } from '../server/engine/triage.ts';
import { HttpError } from '../server/http/errors.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter, RoleResult, RoleRun } from '../runner/adapters/types.ts';
import { ROLE_ANSWER_MAX_CHARS, parseEvent, parseResult } from '../shared/runner-api.ts';
import type { ClaimedJob, FinishRequest, RoleJobResult, RolePayload } from '../shared/runner-api.ts';
import { makeRemote, sh, tempDir } from './helpers/git.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };
const MINUTE = 60_000;
const ANSWER = {
  decision: 'now', size: 'M', risk: 'medium', priority: 'high',
  priority_reason: 'It serves the first goal.',
  checks: [{ cmd: 'node --test test/battery.test.ts', expect: 'exit0' }],
  files: ['web/src/battery.tsx', 'test/battery.test.ts'],
};
/** An answer the product manager may not give: "now" with nothing to test it by. */
const REFUSED = { ...ANSWER, checks: [] };
const ok = (answer: unknown): { result: RoleJobResult } => ({ result: { outcome: 'ok', answer } });
const limit = (resets_at?: number): { result: RoleJobResult } => ({ result: { outcome: 'limit', limit: { window: 'five_hour', ...(resets_at ? { resets_at } : {}), tech: 'five_hour limit' }, detail: 'limit' } });

/**
 * A running loop on one machine, with the task in triage (N-2, from the idea i1). N-1, the ready task the seed makes, is
 * merged unless `ready` is set, so that nothing but triage is there to hand out.
 */
function world(o: { ready?: boolean; engineersMax?: number; engineerSlots?: number } = {}) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { engineersMax: o.engineersMax });
  if (!o.ready) s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  if (o.engineerSlots) s.db.prepare('UPDATE machines SET engineer_slots=?').run(o.engineerSlots);
  addTask(s.db, 'N-2', 2, { stage: 'triage', title: 'Show the battery', body: 'The bar should show the battery.', checks: [], files: [] });
  s.db.prepare("INSERT INTO ideas (id, project_id, text, state, task_ids, created_at) VALUES ('i1','p1','Show the battery','shaping','[\"N-2\"]',?)").run(c.now);
  s.db.prepare("UPDATE tasks SET source='idea', source_ref='i1' WHERE id='N-2'").run();
  c.tick(5000);
  const claim = (slots = SLOTS) => claimWork(ctx, m.machine_id, slots);
  const finish = (job: { id: string }, body: FinishRequest) => finishWork(ctx, m.machine_id, job.id, body);
  const task = () => one<any>(s.db, "SELECT * FROM tasks WHERE id='N-2'");
  const idea = () => one<any>(s.db, "SELECT state FROM ideas WHERE id='i1'").state as string;
  const openPhase = () => all<any>(s.db, "SELECT * FROM phases WHERE task_id='N-2' AND ended_at IS NULL");
  const roleJobs = () => all<any>(s.db, "SELECT * FROM jobs WHERE kind='role' ORDER BY created_at, rowid");
  return { s, c, ctx, m, claim, finish, task, idea, openPhase, roleJobs };
}
type W = ReturnType<typeof world>;
const must = (job: ClaimedJob | null): ClaimedJob => { assert.ok(job, 'a job was handed out'); return job; };
/** Claims the one triage job and finishes it with `body`. */
function round(w: W, body: FinishRequest) { const job = must(w.claim()); w.finish(job, body); return job; }

/** A person made from the product manager template, with the provider they use. */
function addPm(w: W, o: { tier?: string; effort?: string; modelId?: string | null } = {}) {
  w.s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-strong', tier: 'strong', label: 'S' }, { id: 'model-standard', tier: 'standard', label: 'M' }]), w.c.now);
  w.s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, model_tier, model_id, effort) VALUES ('pm1','p1','pm','Product manager','v1',?,?,?)")
    .run(o.tier ?? 'strong', o.modelId ?? null, o.effort ?? 'high');
}

test('two claims make one triage job, and it carries the prompt, the schema and the limits', (t) => {
  const w = world(); t.after(w.s.close);
  const job = must(w.claim());
  assert.equal(w.claim(), null, 'the second claim has nothing to take: the project has a triage job open');
  assert.equal(w.roleJobs().length, 1);
  assert.equal(w.roleJobs()[0].state, 'leased');
  assert.equal(w.roleJobs()[0].task_id, 'N-2');
  assert.equal(w.roleJobs()[0].attempt_id, null);
  const p = job.payload as RolePayload;
  assert.equal(p.kind, 'role'); assert.equal(p.role_name, 'pm');
  assert.equal(p.task.id, 'N-2');
  assert.equal(p.project.key, 'N');
  assert.equal(p.prompt, buildTriagePrompt(w.s.db, 'N-2'));
  assert.deepEqual(p.schema, PM_SCHEMA);
  assert.ok(p.max_seconds > 0 && p.max_usd !== null && p.max_usd > 0);
  assert.equal(w.task().stage, 'triage', 'nothing is decided until the answer comes');
});

test('the oldest task in triage goes first', (t) => {
  const w = world(); t.after(w.s.close);
  addTask(w.s.db, 'N-3', 3, { stage: 'triage', title: 'Older in spirit, newer in time', checks: [], files: [] });
  w.s.db.prepare("UPDATE tasks SET created_at=? WHERE id='N-3'").run(w.c.now + 1);
  w.s.db.prepare("UPDATE tasks SET created_at=? WHERE id='N-2'").run(w.c.now - 10_000);
  assert.equal((must(w.claim()).payload as RolePayload).task.id, 'N-2');
});

test('the product manager\'s person gives the provider, model, tier and effort; with none the runner\'s defaults are asked for', (t) => {
  const none = world(); t.after(none.s.close);
  const bare = must(none.claim()).payload as RolePayload;
  assert.deepEqual(bare.role, { provider_kind: null, model: null, tier: 'standard', effort: 'medium' });
  assert.equal(bare.person_id, null);

  const w = world(); t.after(w.s.close);
  addPm(w);
  const p = must(w.claim()).payload as RolePayload;
  assert.deepEqual(p.role, { provider_kind: 'claude-code', model: 'model-strong', tier: 'strong', effort: 'high' });
  assert.equal(p.person_id, 'pm1');

  const fixed = world(); t.after(fixed.s.close);
  addPm(fixed, { tier: 'standard', effort: 'low', modelId: 'my-own-model' });
  assert.deepEqual((must(fixed.claim()).payload as RolePayload).role, { provider_kind: 'claude-code', model: 'my-own-model', tier: 'standard', effort: 'low' });
});

test('a triage job takes an engineer slot: on the machine, and in the project\'s count', (t) => {
  const onMachine = world({ ready: true, engineersMax: 2 }); t.after(onMachine.s.close);
  assert.equal(must(onMachine.claim()).payload.kind, 'role');
  assert.equal(onMachine.claim(), null, 'the machine has one engineer slot, and the triage run holds it');
  assert.equal(all(onMachine.s.db, "SELECT 1 FROM jobs WHERE kind='build'").length, 0);

  const inProject = world({ ready: true, engineersMax: 1, engineerSlots: 3 }); t.after(inProject.s.close);
  assert.equal(must(inProject.claim()).payload.kind, 'role');
  assert.equal(inProject.claim(), null, 'the project allows one engineer, and the triage run is one');
  const wait = one<any>(inProject.s.db, "SELECT * FROM phases WHERE task_id='N-1' AND ended_at IS NULL");
  assert.equal(wait.phase, 'waiting_slot');
  assert.equal(wait.cause_code, 'waiting_slot');
  assert.match(wait.cause_tech, /1 of 1 busy/);
});

test('triage comes after merge, tests and review jobs, and before a new build', (t) => {
  const w = world({ ready: true, engineersMax: 5, engineerSlots: 5 }); t.after(w.s.close);
  const base = { projectId: 'p1', machineId: w.m.machine_id };
  const bare = { provider_kind: null, model: null, tier: 'standard', effort: 'medium' };
  createJob(w.s.db, { ...base, kind: 'review', payload: { kind: 'review', role: bare } }, w.c.now);
  createJob(w.s.db, { ...base, kind: 'checks', payload: { kind: 'checks' } }, w.c.now);
  createJob(w.s.db, { ...base, kind: 'merge', payload: { kind: 'merge' } }, w.c.now);
  const slots = { free_engineer_slots: 5, free_test_slots: 5 };
  const order = [1, 2, 3, 4, 5].map(() => w.claim(slots)?.payload.kind);
  assert.deepEqual(order, ['merge', 'checks', 'review', 'role', 'build']);
});

test('a usable answer makes the task ready, and the idea it came from shaped', (t) => {
  const w = world(); t.after(w.s.close);
  const job = round(w, ok(ANSWER));
  const task = w.task();
  assert.equal(task.stage, 'ready');
  assert.equal(task.size, 'M'); assert.equal(task.risk, 'medium'); assert.equal(task.priority, 'high');
  assert.deepEqual(JSON.parse(task.checks), ANSWER.checks);
  assert.deepEqual(JSON.parse(task.files), ANSWER.files);
  assert.equal(w.idea(), 'shaped');
  const open = w.openPhase();
  assert.equal(open.length, 1);
  assert.equal(open[0].phase, 'waiting_start');
  assert.equal(open[0].cause_code, 'waiting_start');
  assert.ok(w.ctx.seen.some((m) => m.topic === 'plan'), 'the plan screen is told');
  assert.ok(w.ctx.seen.some((m) => m.topic === 'tasks'));
  assert.equal(one<any>(w.s.db, 'SELECT state FROM jobs WHERE id=?', job.id).state, 'done');
  const line = one<any>(w.s.db, "SELECT before, after FROM changes WHERE table_name='ideas' AND row_id='i1'");
  assert.deepEqual([JSON.parse(line.before), JSON.parse(line.after)], [{ state: 'shaping' }, { state: 'shaped' }], 'the idea\'s change can be undone');
  assert.equal(one<any>(w.s.db, "SELECT state FROM machines").state, 'ready');
  // The job's own finish never reaches the flow's merge: the task has no attempt and none was made.
  assert.equal(all(w.s.db, 'SELECT 1 FROM attempts').length, 0);
  assert.equal(w.claim()?.payload.kind, 'build', 'a task that is ready is built, not given to the product manager again');
  assert.equal(w.roleJobs().length, 1);
});

test('"never" drops the task and its idea; "later" holds the task and still shapes the idea', (t) => {
  const never = world(); t.after(never.s.close);
  round(never, ok({ ...ANSWER, decision: 'never' }));
  assert.equal(never.task().stage, 'dropped');
  assert.equal(never.idea(), 'dropped');
  assert.ok(never.ctx.seen.some((m) => m.topic === 'plan'));

  const later = world(); t.after(later.s.close);
  round(later, ok({ ...ANSWER, decision: 'later' }));
  assert.equal(later.task().stage, 'held');
  assert.equal(later.idea(), 'shaped');
});

test('a task that did not come from an idea shapes without touching any idea, and an idea the owner already sorted stays', (t) => {
  const own = world(); t.after(own.s.close);
  own.s.db.prepare("UPDATE tasks SET source='owner', source_ref=NULL WHERE id='N-2'").run();
  round(own, ok(ANSWER));
  assert.equal(own.task().stage, 'ready');
  assert.equal(own.idea(), 'shaping');
  assert.ok(!own.ctx.seen.some((m) => m.topic === 'plan'));

  const sorted = world(); t.after(sorted.s.close);
  sorted.s.db.prepare("UPDATE ideas SET state='dropped' WHERE id='i1'").run();
  round(sorted, ok(ANSWER));
  assert.equal(sorted.task().stage, 'ready');
  assert.equal(sorted.idea(), 'dropped');
});

test('the model run is kept with the role "pm", for the person who did it', (t) => {
  const w = world(); t.after(w.s.close);
  addPm(w);
  const job = must(w.claim());
  const run = { id: crypto.randomUUID(), kind: 'model_run' as const, data: {
    role: 'pm' as const, provider_kind: 'claude-code', model_id: 'model-strong', effort: 'high', started_at: w.c.now, ended_at: w.c.now + 5, cost_usd: 0.04, cost_estimated: false,
    tokens_in: 900, tokens_out: 120, tokens_cache: null, state: 'ok' as const,
  } };
  assert.equal(parseEvent(run).ok, true, 'the boundary knows the role');
  assert.equal(storeEvents(w.ctx, w.m.machine_id, job.id, [run]), 1);
  const row = one<any>(w.s.db, 'SELECT * FROM model_runs WHERE id=?', run.id);
  assert.equal(row.role, 'pm'); assert.equal(row.task_id, 'N-2'); assert.equal(row.attempt_id, null); assert.equal(row.person_id, 'pm1'); assert.equal(row.project_id, 'p1');
  assert.equal(parseEvent({ ...run, id: crypto.randomUUID(), data: { ...run.data, role: 'janitor' } }).ok, false, 'a role the server does not know is refused');
});

test('a refused answer writes nothing to the task but an open wait with its cause; the third one stops the jobs, and a change to the task starts them again', (t) => {
  const w = world(); t.after(w.s.close);
  const tables = ['tasks', 'events', 'changes', 'questions', 'ideas'];
  const snapshot = () => tables.map((n) => all(w.s.db, `SELECT * FROM ${n}`));
  const before = snapshot();
  const first = round(w, ok(REFUSED));
  assert.deepEqual(snapshot(), before, 'the task, its events, the undo log, the questions and the idea are as they were');
  assert.equal(w.task().stage, 'triage');
  let open = w.openPhase();
  assert.equal(open.length, 1);
  assert.equal(open[0].phase, 'waiting_start');
  assert.equal(open[0].cause_code, 'waiting_triage');
  assert.match(open[0].cause_tech, /1 of 3/); assert.match(open[0].cause_tech, /checks/);
  assert.match(open[0].cause_plain, /no way to test this task/);
  assert.equal(open[0].cause_plain_by, 'template');
  assert.equal(refusedInRow(w.s.db, 'N-2'), 1);
  assert.equal(one<any>(w.s.db, 'SELECT state FROM jobs WHERE id=?', first.id).state, 'done');

  round(w, ok(REFUSED));
  assert.equal(refusedInRow(w.s.db, 'N-2'), 2);
  const third = must(w.claim()); assert.ok(third, 'a third try is made'); w.finish(third, ok('not even an object'));
  assert.equal(refusedInRow(w.s.db, 'N-2'), TRIAGE_MAX_REFUSED);
  assert.deepEqual(snapshot(), before);

  open = w.openPhase();
  assert.equal(open.length, 1);
  assert.equal(open[0].phase, 'waiting_start');
  assert.equal(open[0].cause_code, 'triage_stopped');
  assert.ok(open[0].cause_tech.length > 0 && open[0].cause_plain.length > 0);
  assert.match(open[0].cause_plain, /stopped asking/); assert.match(open[0].cause_plain, /Press "Give a hint"/);
  assert.equal(w.claim(), null, 'no more jobs');
  w.c.tick(24 * 60 * MINUTE);
  assert.equal(w.claim(), null, 'time does not change that');
  assert.equal(w.roleJobs().length, 3);

  // The owner changes the task: the count starts again.
  w.c.tick(MINUTE);
  w.s.db.prepare("UPDATE tasks SET body=?, updated_at=? WHERE id='N-2'").run('The bar should show the battery, in percent.', w.c.now);
  const again = must(w.claim());
  assert.equal(w.roleJobs().length, 4);
  assert.equal(w.openPhase().length, 0, 'the wait ends when the next try starts');
  w.finish(again, ok(ANSWER));
  assert.equal(w.task().stage, 'ready');
});

test('an answer that is not usable at all counts as a refusal, with the reason in both wordings', (t) => {
  const w = world(); t.after(w.s.close);
  round(w, { result: { outcome: 'error', detail: 'The product manager did not answer with the data that was asked for.' } });
  const open = w.openPhase();
  assert.equal(open.length, 1);
  assert.equal(open[0].cause_code, 'waiting_triage');
  assert.match(open[0].cause_tech, /did not answer/);
  assert.match(open[0].cause_plain, /could not be used/);
  assert.equal(refusedInRow(w.s.db, 'N-2'), 1);
  assert.equal(w.task().stage, 'triage');
});

test('a usage limit is not counted, and the next try waits for the reset time; with no reset time, for 15 minutes', (t) => {
  const w = world(); t.after(w.s.close);
  const reset = w.c.now + 90 * MINUTE;
  round(w, limit(reset));
  assert.equal(refusedInRow(w.s.db, 'N-2'), 0);
  assert.equal(w.claim(), null, 'not tried again at once');
  let open = w.openPhase();
  assert.equal(open.length, 1);
  assert.equal(open[0].phase, 'waiting_limit');
  assert.equal(open[0].cause_code, 'waiting_limit');
  assert.match(open[0].cause_tech, new RegExp(new Date(reset).toISOString().slice(11, 16)));
  assert.ok(open[0].cause_plain.length > 0);
  w.c.tick(89 * MINUTE);
  assert.equal(w.claim(), null, 'still waiting just before the reset');
  w.c.tick(2 * MINUTE);
  must(w.claim());

  // No reset time given: the provider's 15 minutes. Three limits in a row do not stop the jobs, because none of them counts.
  const n = world(); t.after(n.s.close);
  for (let i = 0; i < 4; i++) {
    round(n, limit());
    assert.equal(n.claim(), null, 'not at once');
    n.c.tick(LIMIT_FALLBACK_MS - MINUTE);
    assert.equal(n.claim(), null, 'not after 14 minutes');
    n.c.tick(MINUTE);
  }
  assert.equal(n.roleJobs().length, 4);
  assert.equal(refusedInRow(n.s.db, 'N-2'), 0);
  open = n.openPhase();
  assert.equal(open.length, 1);
  assert.equal(open[0].cause_code, 'waiting_limit', 'the wait of the last limit is still shown until the next try starts');
  must(n.claim());
  assert.equal(n.openPhase().length, 0);
});

test('a failure of the machine is not counted either, and the next try waits 5 minutes', (t) => {
  const w = world(); t.after(w.s.close);
  for (let i = 0; i < 4; i++) {
    round(w, i % 2 ? { result: { outcome: 'env_failed', detail: 'No provider is set for this work.' } } : { error: 'The disk is full.' });
    assert.equal(refusedInRow(w.s.db, 'N-2'), 0);
    assert.equal(w.claim(), null, 'not at once');
    const open = w.openPhase();
    assert.equal(open.length, 1);
    assert.equal(open[0].phase, 'waiting_start');
    assert.equal(open[0].cause_code, 'waiting_retry');
    assert.ok(open[0].cause_tech.length > 0 && open[0].cause_plain.length > 0);
    w.c.tick(5 * MINUTE - 1000);
    assert.equal(w.claim(), null, 'not before the 5 minutes are over');
    w.c.tick(1000);
    // Three failures of the machine in a row stop the task (test/engine-triage-env-cap.test.ts), so a change by the owner starts the row again.
    if (i === 1) w.s.db.prepare("UPDATE tasks SET updated_at=? WHERE id='N-2'").run(w.c.now);
  }
  assert.equal(w.roleJobs().length, 4);
  assert.equal(w.roleJobs()[0].state, 'failed');
  assert.equal(w.task().stage, 'triage');
});

test('limits and machine failures between refused answers neither add to the three nor start them again', (t) => {
  const w = world(); t.after(w.s.close);
  round(w, ok(REFUSED));
  round(w, limit());
  w.c.tick(LIMIT_FALLBACK_MS);
  round(w, ok(REFUSED));
  round(w, { error: 'The disk is full.' });
  w.c.tick(5 * MINUTE);
  assert.equal(refusedInRow(w.s.db, 'N-2'), 2);
  round(w, ok(REFUSED));
  assert.equal(refusedInRow(w.s.db, 'N-2'), 3);
  w.c.tick(60 * MINUTE);
  assert.equal(w.claim(), null);
  assert.equal(w.openPhase()[0].cause_code, 'triage_stopped');
});

test('a lost lease lets a new job be made at once, and the late report of the old one changes nothing', (t) => {
  const w = world(); t.after(w.s.close);
  const first = must(w.claim());
  assert.equal(w.claim(), null);
  w.c.tick(w.ctx.leaseMs + 1000);
  assert.equal(expireLeases(w.ctx).length, 1);
  assert.equal(one<any>(w.s.db, 'SELECT state FROM jobs WHERE id=?', first.id).state, 'lost');
  const second = must(w.claim());
  assert.notEqual(second.id, first.id);
  assert.equal(w.roleJobs().length, 2);
  const late = w.finish(first, ok(ANSWER));
  assert.equal(late.ignored, true);
  assert.equal(w.task().stage, 'triage', 'the lost job\'s answer was not used');
  w.finish(second, ok(ANSWER));
  assert.equal(w.task().stage, 'ready');
});

test('a loop that is not running gets no triage job', (t) => {
  const w = world(); t.after(w.s.close);
  for (const state of ['stopped', 'stopping', 'setting_up']) {
    w.s.db.prepare('UPDATE loops SET state=?').run(state);
    assert.equal(w.claim(), null, state);
  }
  assert.equal(w.roleJobs().length, 0);
  w.s.db.prepare("UPDATE loops SET state='running'").run();
  must(w.claim());
});

test('the hold that stops a build for a provider stops its triage too', (t) => {
  const w = world(); t.after(w.s.close);
  addPm(w);
  // A build of the same provider ended in a usage limit that lifts in an hour.
  const reset = w.c.now + 60 * MINUTE;
  const id = createJob(w.s.db, { kind: 'build', projectId: 'p1', machineId: w.m.machine_id, payload: { kind: 'build', role: { provider_kind: 'claude-code' } } }, w.c.now);
  w.s.db.prepare("UPDATE jobs SET state='done', ended_at=?, result=? WHERE id=?").run(w.c.now, JSON.stringify({ outcome: 'limit', limit: { window: 'five_hour', resets_at: reset, tech: 'limit' } }), id);
  assert.equal(w.claim(), null);
  w.c.tick(61 * MINUTE);
  must(w.claim());
});

test('the pace of the loop stops triage like it stops a build', (t) => {
  const w = world(); t.after(w.s.close);
  addPm(w);
  // The loop may use none of the week, and a figure with a reset time is known for the provider.
  w.s.db.prepare("UPDATE loops SET week_share=0 WHERE project_id='p1'").run();
  w.s.db.prepare('INSERT INTO limit_samples (provider_id, "window", used_pct, resets_at, at) VALUES (?,?,?,?,?)').run('v1', 'week', 10, w.c.now + 3 * 86_400_000, w.c.now);
  assert.equal(w.claim(), null);
  w.s.db.prepare("UPDATE loops SET week_share=100 WHERE project_id='p1'").run();
  w.s.db.prepare("UPDATE limit_samples SET used_pct=1").run();
  must(w.claim());
});

test('an answer that comes after the task was sorted by hand changes nothing', (t) => {
  const w = world(); t.after(w.s.close);
  const job = must(w.claim());
  w.s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-2'").run();
  w.finish(job, ok(ANSWER));
  assert.equal(w.task().stage, 'dropped');
  assert.equal(w.openPhase().length, 0);
  assert.equal(w.idea(), 'shaping');
  assert.equal(one<any>(w.s.db, 'SELECT state FROM jobs WHERE id=?', job.id).state, 'done');
});

test('the boundary checks a role result, and keeps any shape of answer for the server to judge', (t) => {
  const w = world(); t.after(w.s.close);
  assert.equal(parseResult('role', { outcome: 'weird' }).ok, false);
  assert.equal(parseResult('role', { outcome: 'ok', detail: 5 }).ok, false);
  assert.equal(parseResult('role', { outcome: 'limit', limit: { window: 1 } }).ok, false);
  assert.equal(parseResult('role', { outcome: 'ok', answer: 'x'.repeat(ROLE_ANSWER_MAX_CHARS + 1) }).ok, false);
  const kept = parseResult('role', { outcome: 'ok', answer: [1, 2], extra: 'dropped' });
  assert.deepEqual(kept.ok && kept.value, { outcome: 'ok', answer: [1, 2] });

  const job = must(w.claim());
  assert.throws(() => w.finish(job, { result: { outcome: 'ok', answer: 'x'.repeat(ROLE_ANSWER_MAX_CHARS + 1) } }), (e) => e instanceof HttpError && e.status === 400);
  assert.throws(() => w.finish(job, { result: { outcome: 'nonsense' } as never }), (e) => e instanceof HttpError && e.status === 400);
  assert.equal(one<any>(w.s.db, 'SELECT state FROM jobs WHERE id=?', job.id).state, 'leased', 'nothing was changed');
  assert.equal(w.task().stage, 'triage');
});

// ---------- the runner ----------

type Hook = (path: string, init: RequestInit | undefined) => Response | undefined | Promise<Response | undefined>;
const tail = (url: string) => new URL(url).pathname.replace('/api/runner/', '');

/** A provider that cannot edit (like an OpenAI-compatible endpoint), built on the fake one, that answers as it is told. */
function reader(answer: () => Promise<Partial<RoleResult>> | Partial<RoleResult>) {
  const seen = { runs: [] as RoleRun[], cwdHadReadme: false, checkouts: '', started: null as null | (() => void), release: () => {} };
  const adapter: ProviderAdapter = {
    ...fakeAdapter,
    capabilities: { ...fakeAdapter.capabilities, edits: false, shell: false },
    async run(run) {
      seen.runs.push(run);
      seen.cwdHadReadme = existsSync(join(run.cwd, 'README.md'));
      seen.checkouts = sh(join(run.cwd, '..', '..', '..', 'repos', 'N'), 'worktree', 'list');
      seen.started?.();
      return { state: 'ok', text: '', usage: { tokensIn: 700, tokensOut: 90, costEstimated: false, costUsd: 0.03 }, limitsSeen: [], durationMs: 3, ...(await answer()) };
    },
  };
  return { adapter, seen };
}

async function runnerWorld(adapter: ProviderAdapter) {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const claims: { free_engineer_slots: number }[] = [];
  const hooks: { before?: Hook } = {};
  const net: typeof fetch = async (input, init) => {
    const path = tail(String(input));
    if (path === 'claim' && typeof init?.body === 'string') claims.push(JSON.parse(init.body));
    return (await hooks.before?.(path, init)) ?? fetch(input, init);
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: adapter.kind, name: 'Test laptop', pollMs: 20, fetch: net,
    adapters: registryOf([adapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  const machineId = one<{ id: string }>(s.db, 'SELECT id FROM machines').id;
  seedProject(s.db, machineId, { repoUrl: remote.remote });
  s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  addTask(s.db, 'N-2', 2, { stage: 'triage', title: 'Show the battery', body: 'The bar should show the battery.', checks: [], files: [] });
  const runner = new Runner(config);
  const close = async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  };
  const task = () => one<any>(s.db, "SELECT * FROM tasks WHERE id='N-2'");
  return { s, runner, home, claims, hooks, close, task };
}

test('a runner runs a claimed triage job on a scratch repository with a provider that cannot edit, and leaves no checkout behind', async (t) => {
  const { adapter, seen } = reader(() => ({ structured: ANSWER }));
  const w = await runnerWorld(adapter); t.after(w.close);
  assert.equal(await w.runner.runOnce(), true);

  assert.equal(w.task().stage, 'ready', 'the answer shaped the task');
  assert.deepEqual(JSON.parse(w.task().files), ANSWER.files);
  const job = one<any>(w.s.db, "SELECT * FROM jobs WHERE kind='role'");
  assert.equal(job.state, 'done');
  assert.equal(JSON.parse(job.result).outcome, 'ok');

  // What the provider was given: a read-only run, no network, a checkout of the main line, and the server's prompt and schema.
  assert.equal(seen.runs.length, 1);
  const run = seen.runs[0];
  assert.deepEqual(run.access, { mode: 'read', writable: [], tools: ['read'], network: false });
  assert.deepEqual(run.output?.schema, PM_SCHEMA);
  assert.match(run.prompt, /Show the battery/);
  assert.ok(seen.cwdHadReadme, 'the checkout held the main line');
  assert.match(seen.checkouts, /read-/, 'the checkout was a worktree of the clone while it ran');

  // The run is reported as the product manager's.
  const reported = one<any>(w.s.db, 'SELECT * FROM model_runs WHERE job_id=?', job.id);
  assert.equal(reported.role, 'pm'); assert.equal(reported.task_id, 'N-2'); assert.equal(reported.state, 'ok'); assert.equal(reported.tokens_in, 700);

  // Nothing is left: no folder, no registered worktree, no branch.
  assert.equal(existsSync(run.cwd), false);
  const repo = join(w.home, 'repos', 'N');
  assert.equal(sh(repo, 'worktree', 'list').split('\n').length, 1);
  assert.equal(sh(repo, 'branch', '--list', 'loop/*'), '');
  assert.deepEqual(readdirSync(join(w.home, 'worktrees', 'N')), []);
});

test('a runner that is told no usable answer, or a limit, reports it and still removes the checkout', async (t) => {
  let step = 0;
  const { adapter, seen } = reader(() => (step++ === 0 ? { state: 'limit', limit: { window: 'five_hour', resetsAt: Date.now() + 3 * 3600_000, tech: 'five hour limit' } } : { structured: undefined }));
  const w = await runnerWorld(adapter); t.after(w.close);
  assert.equal(await w.runner.runOnce(), true);
  assert.equal(w.task().stage, 'triage');
  assert.equal(JSON.parse(one<any>(w.s.db, "SELECT result FROM jobs WHERE kind='role'").result).outcome, 'limit');
  assert.equal(one<any>(w.s.db, "SELECT phase FROM phases WHERE task_id='N-2' AND ended_at IS NULL").phase, 'waiting_limit');
  assert.equal(await w.runner.runOnce(), false, 'the limit holds the next try');
  assert.deepEqual(readdirSync(join(w.home, 'worktrees', 'N')), []);
  assert.ok(seen.runs.length >= 1);
});

test('a runner counts a triage job against its engineer slots', async (t) => {
  let release = () => {};
  const { adapter, seen } = reader(() => new Promise((done) => { release = () => done({ structured: ANSWER }); }));
  const began = new Promise<void>((r) => { seen.started = r; });
  const w = await runnerWorld(adapter); t.after(w.close);
  const active = await w.runner.claimOne();
  assert.ok(active, 'the job was claimed');
  await began;
  assert.equal(await w.runner.claimOne(), null, 'the only engineer slot is taken by the triage job');
  assert.deepEqual(w.claims.map((c) => c.free_engineer_slots), [1, 0]);
  release();
  await active.done;
  assert.equal(w.task().stage, 'ready');
  assert.deepEqual(readdirSync(join(w.home, 'worktrees', 'N')), []);
});
