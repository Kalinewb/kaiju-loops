// The lead runs every few minutes: a running loop whose lead person is set to run every so many minutes is given a lead job (a role
// job with no task), and its answer is applied with its reasons. Driven directly with a fixed clock, like the triage and split jobs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { createJob } from '../server/engine/jobs.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { LEAD_JOBS, leadDue, openLeadJobs } from '../server/engine/lead-job.ts';
import { finishWork } from '../server/engine/report.ts';
import { LEAD_SCHEMA, leadWords } from '../server/engine/roles/lead.ts';
import type { ClaimedJob, FinishRequest, LeadPayload, RolePayload } from '../shared/runner-api.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };
const MINUTE = 60_000;

/** The lead's answer that sets one task's priority; every other field is null, as LEAD_SCHEMA asks. */
const critical = (id = 'N-1') => ({
  updates: [{ id, why: 'It blocks the first goal.', priority: 'critical', priority_reason: null, model_tier: null, effort: null, allow_test_edits: null, deps: null }],
});
const ok = (answer: unknown): FinishRequest => ({ result: { outcome: 'ok', answer } });

/**
 * A running loop on one machine with a working lead person (every 10 minutes) and one open task, N-1, that is held, so that
 * no build is there to hand out beside the lead's job. `ready` makes N-1 ready (a build can start for it) instead.
 */
function world(o: { ready?: boolean; engineersMax?: number; engineerSlots?: number; runs?: string; runsArg?: number | null; working?: number; lead?: boolean } = {}) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { engineersMax: o.engineersMax ?? 2 });
  s.db.prepare("UPDATE tasks SET title='Show the battery', stage=?, priority='medium' WHERE id='N-1'").run(o.ready ? 'ready' : 'held');
  if (o.engineerSlots) s.db.prepare('UPDATE machines SET engineer_slots=?').run(o.engineerSlots);
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-strong', tier: 'strong', label: 'S' }]), c.now);
  if (o.lead !== false) {
    s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, model_tier, effort, runs, runs_arg, working) VALUES ('lead1','p1','lead','Lead','v1','strong','high',?,?,?)")
      .run(o.runs ?? 'every_minutes', o.runsArg === undefined ? 10 : o.runsArg, o.working ?? 1);
  }
  c.tick(5000);
  const claim = (slots = SLOTS) => claimWork(ctx, m.machine_id, slots);
  const finish = (job: { id: string }, body: FinishRequest) => finishWork(ctx, m.machine_id, job.id, body);
  const task = (id = 'N-1') => one<any>(s.db, 'SELECT * FROM tasks WHERE id=?', id);
  const leadJobs = () => all<any>(s.db, `SELECT * FROM jobs WHERE ${LEAD_JOBS} ORDER BY created_at, rowid`);
  const roleJobs = () => all<any>(s.db, "SELECT * FROM jobs WHERE kind='role' ORDER BY created_at, rowid");
  /** Every row an answer may write. */
  const written = () => JSON.stringify(['tasks', 'task_deps', 'events', 'changes', 'phases'].map((table) => all(s.db, `SELECT * FROM ${table} ORDER BY 1, 2`)));
  return { s, c, ctx, m, claim, finish, task, leadJobs, roleJobs, written };
}
type W = ReturnType<typeof world>;
const must = (job: ClaimedJob | null): ClaimedJob => { assert.ok(job, 'a job was handed out'); return job; };
const leadOf = (job: ClaimedJob) => job.payload as unknown as LeadPayload;

test('a claim hands the lead of a running loop a job with no task, with its person, the schema and a prompt that names the open work', (t) => {
  const w = world(); t.after(w.s.close);
  const job = must(w.claim());
  const p = leadOf(job);
  assert.equal(p.kind, 'role'); assert.equal(p.role_name, 'lead');
  assert.equal('task' in p, false, 'the lead has no task');
  assert.equal(p.person_id, 'lead1');
  assert.deepEqual(p.schema, LEAD_SCHEMA);
  assert.match(p.prompt, /Show the battery/);
  assert.equal(p.project.key, 'N');
  assert.deepEqual(p.role, { provider_kind: 'claude-code', model: 'model-strong', tier: 'strong', effort: 'high' });
  assert.ok(p.max_seconds > 0 && p.max_usd !== null && p.max_usd > 0);
  const row = w.leadJobs();
  assert.equal(row.length, 1);
  assert.equal(row[0].state, 'leased'); assert.equal(row[0].task_id, null); assert.equal(row[0].attempt_id, null); assert.equal(row[0].machine_id, w.m.machine_id);
  assert.equal(one<any>(w.s.db, 'SELECT state FROM machines').state, 'running');
  assert.equal(openLeadJobs(w.s.db, 'p1'), 1);
});

test('no second lead job while one is open, none until the interval has passed since the last was made, and then one again', (t) => {
  const w = world(); t.after(w.s.close);
  const first = must(w.claim());
  assert.equal(w.claim(), null, 'the first lead job is still open');
  w.c.tick(30 * MINUTE);
  assert.equal(w.claim(), null, 'still open, however long it takes');
  w.finish(first, ok({ updates: [] }));
  must(w.claim()); // it was made 30 minutes ago, and the lead has waited its 10
  assert.equal(w.leadJobs().length, 2);
});

test('the wait is counted from when the last lead job was made, to the minute', (t) => {
  const w = world(); t.after(w.s.close);
  const first = must(w.claim());
  const made = w.leadJobs()[0].created_at as number;
  w.c.tick(2 * MINUTE);
  w.finish(first, ok({ updates: [] }));
  w.c.now = made + 10 * MINUTE - 1;
  assert.equal(w.claim(), null, 'one millisecond short of 10 minutes');
  assert.equal(leadDue(w.s.db, 'p1', w.c.now), false);
  w.c.now = made + 10 * MINUTE;
  assert.equal(leadDue(w.s.db, 'p1', w.c.now), true);
  must(w.claim());
  assert.equal(w.leadJobs().length, 2);
});

test('runs_arg names the minutes, and 10 is used when it names none', (t) => {
  const three = world({ runsArg: 3 }); t.after(three.s.close);
  must(three.claim()); // the first run is due at once
  const made = three.leadJobs()[0].created_at as number;
  three.finish(three.leadJobs()[0], ok({ updates: [] }));
  three.c.now = made + 3 * MINUTE - 1;
  assert.equal(three.claim(), null);
  three.c.now = made + 3 * MINUTE;
  must(three.claim());
  assert.equal(three.leadJobs().length, 2);

  const none = world({ runsArg: null }); t.after(none.s.close);
  must(none.claim());
  const at = none.leadJobs()[0].created_at as number;
  none.finish(none.leadJobs()[0], ok({ updates: [] }));
  none.c.now = at + 9 * MINUTE;
  assert.equal(none.claim(), null);
  none.c.now = at + 10 * MINUTE;
  must(none.claim());
});

test('a lead job that ended in a limit, a failure or a lost lease still counts for the wait', (t) => {
  for (const how of ['limit', 'env_failed', 'error', 'failed', 'lost'] as const) {
    const w = world(); t.after(w.s.close);
    const job = must(w.claim());
    if (how === 'lost') { w.c.tick(w.ctx.leaseMs + MINUTE); expireLeases(w.ctx); }
    else if (how === 'failed') w.finish(job, { error: 'the machine fell over' });
    // A limit lifts after a minute here: its hold (the provider's own, 15 minutes when none is given) is shorter than the interval.
    else w.finish(job, { result: { outcome: how, detail: how, ...(how === 'limit' ? { limit: { window: 'five_hour', resets_at: w.c.now + MINUTE, tech: 'limit' } } : {}) } });
    const ended = one<any>(w.s.db, `SELECT state FROM jobs WHERE ${LEAD_JOBS}`).state;
    assert.equal(ended, how === 'lost' ? 'lost' : how === 'failed' ? 'failed' : 'done', how);
    const made = w.leadJobs()[0].created_at as number;
    w.c.now = made + 10 * MINUTE - 1;
    assert.equal(w.claim(), null, `${how}: the wait is the interval`);
    w.c.now = made + 10 * MINUTE;
    must(w.claim());
    assert.equal(w.leadJobs().length, 2, how);
  }
});

test('no lead job without a working lead person who runs every so many minutes, without a running loop, without open work, or while the provider is held', (t) => {
  const none = world({ lead: false }); t.after(none.s.close);
  assert.equal(none.claim(), null, 'no lead person');
  const off = world({ working: 0 }); t.after(off.s.close);
  assert.equal(off.claim(), null, 'the lead is not working');
  for (const runs of ['always', 'every_change', 'every_n_merges', 'daily', 'on_ask', 'queue_low', 'ideas_low']) {
    const w = world({ runs }); t.after(w.s.close);
    assert.equal(w.claim(), null, `runs ${runs} is not scheduled yet`);
  }
  const stopped = world(); t.after(stopped.s.close);
  stopped.s.db.prepare("UPDATE loops SET state='stopped' WHERE project_id='p1'").run();
  assert.equal(stopped.claim(), null, 'the loop is stopped');
  const empty = world(); t.after(empty.s.close);
  empty.s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  addTask(empty.s.db, 'N-2', 2, { stage: 'dropped' });
  assert.equal(empty.claim(), null, 'every task is merged or dropped');
  addTask(empty.s.db, 'N-3', 3, { stage: 'held' });
  must(empty.claim());

  const held = world(); t.after(held.s.close);
  const reset = held.c.now + 60 * MINUTE;
  const id = createJob(held.s.db, { kind: 'build', projectId: 'p1', machineId: held.m.machine_id, payload: { kind: 'build', role: { provider_kind: 'claude-code' } } }, held.c.now);
  held.s.db.prepare("UPDATE jobs SET state='done', ended_at=?, result=? WHERE id=?").run(held.c.now, JSON.stringify({ outcome: 'limit', limit: { window: 'five_hour', resets_at: reset, tech: 'limit' } }), id);
  assert.equal(held.claim(), null, 'the provider is held by a usage limit');
  held.c.tick(61 * MINUTE);
  must(held.claim());
  assert.equal(none.leadJobs().length + off.leadJobs().length + stopped.leadJobs().length, 0);

  const paced = world(); t.after(paced.s.close);
  paced.s.db.prepare("UPDATE loops SET week_share=0 WHERE project_id='p1'").run();
  paced.s.db.prepare('INSERT INTO limit_samples (provider_id, "window", used_pct, resets_at, at) VALUES (?,?,?,?,?)').run('v1', 'week', 10, paced.c.now + 3 * 86_400_000, paced.c.now);
  assert.equal(paced.claim(), null, 'the pace of the loop holds it like a build');
  paced.s.db.prepare("UPDATE loops SET week_share=100 WHERE project_id='p1'").run();
  paced.s.db.prepare('UPDATE limit_samples SET used_pct=1').run();
  must(paced.claim());
});

test('the lead of a project that lives on another machine is not given to this one', (t) => {
  const w = world(); t.after(w.s.close);
  const other = joinMachine(w.s.db, 'Desktop');
  assert.equal(claimWork(w.ctx, other.machine_id, SLOTS), null, 'the project lives on the first machine');
  assert.equal(w.leadJobs().length, 0);
  must(w.claim());
});

test('an answer that sets a priority changes the task, writes the change line and the event, and tells the open screens', (t) => {
  const w = world(); t.after(w.s.close);
  const job = must(w.claim());
  w.ctx.seen.length = 0;
  assert.deepEqual(w.finish(job, ok(critical())), { ok: true, ignored: false });
  const task = w.task();
  assert.equal(task.priority, 'critical');
  assert.equal(task.priority_reason_code, 'lead_priority');
  assert.equal(task.priority_reason_tech, 'critical (lead): It blocks the first goal.');
  assert.equal(task.priority_reason_plain, leadWords('lead_priority', { priority: 'critical', detail: 'It blocks the first goal.' }).plain);
  const line = one<any>(w.s.db, "SELECT before, after FROM changes WHERE table_name='tasks' AND row_id='N-1'");
  assert.equal(JSON.parse(line.before).priority, 'medium'); assert.equal(JSON.parse(line.after).priority, 'critical');
  const events = all<any>(w.s.db, "SELECT * FROM events WHERE task_id='N-1' AND kind='priority'");
  assert.equal(events.length, 1);
  assert.equal(events[0].text_code, 'lead_priority');
  assert.ok(events[0].text_tech && events[0].text_plain); assert.notEqual(events[0].text_tech, events[0].text_plain);
  assert.equal(events[0].actor_kind, 'person'); assert.equal(events[0].actor_id, 'lead1');
  const topics = new Set(w.ctx.seen.map((m) => m.topic));
  assert.ok(topics.has('tasks') && topics.has('plan'), 'the board and the plan are told');
  assert.equal(one<any>(w.s.db, `SELECT state FROM jobs WHERE ${LEAD_JOBS}`).state, 'done');
  assert.equal(one<any>(w.s.db, 'SELECT state FROM machines').state, 'ready');
  assert.equal(all(w.s.db, 'SELECT 1 FROM attempts').length, 0, 'a lead job has no attempt');
});

test('an answer that changes nothing, or a task of another project, writes nothing and tells no screen', (t) => {
  const w = world(); t.after(w.s.close);
  const job = must(w.claim());
  const before = w.written();
  w.ctx.seen.length = 0;
  w.finish(job, ok({ updates: [{ ...critical().updates[0], priority: 'medium' }, { ...critical().updates[0], id: 'X-9' }] }));
  assert.equal(w.written(), before);
  assert.ok(!w.ctx.seen.some((m) => m.topic === 'plan' || m.topic === 'events'));
});

test('a limit, a failure of the machine, an error and a failed job change no task and write no event', (t) => {
  const bodies: [string, FinishRequest][] = [
    ['limit', { result: { outcome: 'limit', limit: { window: 'five_hour', tech: 'limit' }, detail: 'limit', answer: critical() } }],
    ['env_failed', { result: { outcome: 'env_failed', detail: 'no disk', answer: critical() } }],
    ['error', { result: { outcome: 'error', detail: 'no usable answer', answer: critical() } }],
    ['failed job', { error: 'the runner failed' }],
  ];
  for (const [name, body] of bodies) {
    const w = world(); t.after(w.s.close);
    const job = must(w.claim());
    const before = w.written();
    w.ctx.seen.length = 0;
    assert.equal(w.finish(job, body).ignored, false, name);
    assert.equal(w.written(), before, name);
    assert.equal(w.task().priority, 'medium', name);
    assert.deepEqual(w.ctx.seen.map((m) => m.topic).filter((x) => x === 'tasks' || x === 'plan' || x === 'events'), [], name);
  }
});

test('an answer that cannot be read changes nothing', (t) => {
  for (const answer of [undefined, null, 'move N-1 up', [], { updates: 'N-1' }, { updates: [{ id: 'N-1' }] }, { updates: [{ ...critical().updates[0], priority: 'urgent' }] }]) {
    const w = world(); t.after(w.s.close);
    const job = must(w.claim());
    const before = w.written();
    w.finish(job, ok(answer));
    assert.equal(w.written(), before, JSON.stringify(answer));
    assert.equal(one<any>(w.s.db, `SELECT state FROM jobs WHERE ${LEAD_JOBS}`).state, 'done');
  }
});

test('triage and split still go first when no lead is due, and the lead goes before them when it is', (t) => {
  const triage = world({ lead: false, engineersMax: 3, engineerSlots: 3 }); t.after(triage.s.close);
  addTask(triage.s.db, 'N-2', 2, { stage: 'triage', title: 'Sort me', checks: [], files: [] });
  assert.equal((must(triage.claim()).payload as RolePayload).role_name, 'pm');

  const split = world({ lead: false, engineersMax: 3, engineerSlots: 3 }); t.after(split.s.close);
  addTask(split.s.db, 'N-2', 2, { stage: 'held', title: 'Too big' });
  split.s.db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_tech, cause_plain, cause_plain_by, started_at) VALUES ('ph2','N-2','p1','held','split_waiting','t','The product manager is splitting it.','template',?)").run(split.c.now);
  assert.equal((must(split.claim()).payload as RolePayload).role_name, 'split');

  // A lead that is not due (its time has not come) leaves the way to triage.
  const waits = world({ engineersMax: 3, engineerSlots: 3 }); t.after(waits.s.close);
  must(waits.claim());
  waits.finish(waits.leadJobs()[0], ok({ updates: [] }));
  addTask(waits.s.db, 'N-2', 2, { stage: 'triage', title: 'Sort me', checks: [], files: [] });
  assert.equal((must(waits.claim()).payload as RolePayload).role_name, 'pm');

  // A lead that is due goes first, and then triage follows (the lead's job takes one of the engineers).
  const due = world({ engineersMax: 3, engineerSlots: 3 }); t.after(due.s.close);
  addTask(due.s.db, 'N-2', 2, { stage: 'triage', title: 'Sort me', checks: [], files: [] });
  assert.equal((must(due.claim()).payload as RolePayload).role_name, 'lead');
  assert.equal((must(due.claim()).payload as RolePayload).role_name, 'pm');
});

test('a lead job is a busy engineer: with one engineer allowed no build starts until it ends', (t) => {
  const w = world({ ready: true, engineersMax: 1, engineerSlots: 3 }); t.after(w.s.close);
  const job = must(w.claim());
  assert.equal(leadOf(job).role_name, 'lead');
  assert.equal(w.claim(), null, 'the project allows one engineer, and the lead is one');
  assert.equal(all(w.s.db, "SELECT 1 FROM jobs WHERE kind='build'").length, 0);
  const wait = one<any>(w.s.db, "SELECT * FROM phases WHERE task_id='N-1' AND ended_at IS NULL");
  assert.equal(wait.cause_code, 'waiting_slot');
  assert.match(wait.cause_tech, /1 of 1 busy/);
  w.finish(job, ok({ updates: [] }));
  assert.equal(must(w.claim()).payload.kind, 'build', 'the engineer is free again, and the lead is not due yet');

  // The same holds for triage and for a split: a lead job open keeps them waiting too.
  const triage = world({ lead: false, engineersMax: 1, engineerSlots: 3 }); t.after(triage.s.close);
  addTask(triage.s.db, 'N-2', 2, { stage: 'triage', title: 'Sort me', checks: [], files: [] });
  createJob(triage.s.db, { kind: 'role', projectId: 'p1', machineId: triage.m.machine_id, payload: { kind: 'role', role_name: 'lead' } }, triage.c.now);
  triage.s.db.prepare("UPDATE jobs SET state='leased', lease_until=?", ).run(triage.c.now + 60 * MINUTE);
  assert.equal(openLeadJobs(triage.s.db, 'p1'), 1);
  assert.equal(triage.claim(), null, 'triage waits for the lead\'s engineer');
});

test('a lost lease of a lead job ends it without error and without touching a task', (t) => {
  const w = world(); t.after(w.s.close);
  const job = must(w.claim());
  const before = w.written();
  w.c.tick(w.ctx.leaseMs + MINUTE);
  const lost = expireLeases(w.ctx);
  assert.equal(lost.length, 1);
  assert.equal(lost[0].id, job.id);
  assert.equal(one<any>(w.s.db, `SELECT state FROM jobs WHERE ${LEAD_JOBS}`).state, 'lost');
  assert.equal(w.written(), before);
  assert.equal(openLeadJobs(w.s.db, 'p1'), 0);
  // The late report of the old job changes nothing.
  assert.deepEqual(w.finish(job, ok(critical())), { ok: true, ignored: true });
  assert.equal(w.task().priority, 'medium');
  assert.equal(w.written(), before);
  // The machine is asleep for the moment: the lead is asked again after the interval, not at once.
  assert.equal(w.claim(), null);
});
