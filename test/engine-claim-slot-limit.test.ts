// Every claim stops at the project's engineer limit, whichever kind of work holds the engineers: building tasks, and open triage,
// split and lead jobs all add up in busyEngineers (server/engine/busy.ts). Driven directly through claimWork with a fixed clock,
// with a project that allows one engineer on a machine with three slots (or three engineers, where a case adds up).
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { createJob } from '../server/engine/jobs.ts';
import type { ClaimedJob, RolePayload } from '../shared/runner-api.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };

/** A running loop on a machine with 3 engineer slots; N-1 is a task that is ready, and nothing else is there until a case adds it. */
function world(engineersMax = 1) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=3').run();
  seedProject(s.db, m.machine_id, { engineersMax });
  s.db.prepare("UPDATE tasks SET stage='ready', title='Show the battery', body='The bar should show the battery.' WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-strong', tier: 'strong', label: 'S' }]), c.now);
  s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, model_tier, effort, working) VALUES ('pm1','p1','pm','Product manager','v1','strong','high',1)").run();
  c.tick(5000);
  const claim = () => claimWork(ctx, m.machine_id, SLOTS);
  /** An open role job of the project, made by hand: leased to the machine, or left queued. */
  const roleJob = (role_name: 'pm' | 'split' | 'lead', state: 'leased' | 'queued' = 'leased') => {
    const id = createJob(s.db, { kind: 'role', projectId: 'p1', machineId: m.machine_id, payload: { kind: 'role', role_name } }, c.now);
    if (state === 'leased') s.db.prepare("UPDATE jobs SET state='leased', lease_until=? WHERE id=?").run(c.now + ctx.leaseMs, id);
    return id;
  };
  const done = (id: string) => s.db.prepare("UPDATE jobs SET state='done', ended_at=?, lease_until=NULL WHERE id=?").run(c.now, id);
  /** A task in triage, waiting for the product manager. */
  const triageTask = (id = 'N-2', seq = 2) => addTask(s.db, id, seq, { stage: 'triage', title: 'Triage me', checks: [], files: [] });
  /** A task that used up its tries and waits for its split. */
  const splitTask = (id = 'N-3', seq = 3) => {
    addTask(s.db, id, seq, { stage: 'held', title: 'Too big', body: 'A big task.' });
    s.db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_tech, cause_plain, cause_plain_by, started_at) VALUES (?,?,'p1','held','split_waiting','t','The product manager is splitting it.','template',?)")
      .run(`ph-${id}`, id, c.now);
  };
  /** A working lead person who runs every 10 minutes, so that a lead job is due at once. */
  const leadDue = () => s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, model_tier, effort, runs, runs_arg, working) VALUES ('lead1','p1','lead','Lead','v1','strong','high','every_minutes',10,1)").run();
  const jobs = (where: string) => all<any>(s.db, `SELECT * FROM jobs WHERE ${where}`);
  const roleNames = () => all<any>(s.db, "SELECT payload FROM jobs WHERE kind='role'").map((j) => (JSON.parse(j.payload) as { role_name: string }).role_name).sort();
  const phase = (id = 'N-1') => one<any>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', id);
  return { s, c, m, claim, roleJob, done, triageTask, splitTask, leadDue, jobs, roleNames, phase };
}
const roleOf = (job: ClaimedJob | null) => { assert.ok(job, 'a job was handed out'); return (job.payload as RolePayload).role_name; };

test('an open split job holds back triage and a build, and the ready task says 1 of 1 busy', (t) => {
  const w = world(); t.after(w.s.close);
  w.roleJob('split');
  w.triageTask();
  assert.equal(w.claim(), null);
  assert.deepEqual(w.roleNames(), ['split'], 'no triage job was made');
  assert.equal(w.jobs("kind='build'").length, 0, 'no build job was made');
  assert.equal(w.phase().phase, 'waiting_slot');
  assert.match(w.phase().cause_tech, /1 of 1 busy/);
  assert.equal(one<any>(w.s.db, "SELECT stage FROM tasks WHERE id='N-2'").stage, 'triage');
  assert.equal(one<any>(w.s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'ready');
});

test('with the split job finished, the same claim hands out triage', (t) => {
  const w = world(); t.after(w.s.close);
  const split = w.roleJob('split');
  w.triageTask();
  assert.equal(w.claim(), null);
  w.done(split);
  assert.equal(roleOf(w.claim()), 'pm');
});

test('an open triage job holds back a split', (t) => {
  const w = world(); t.after(w.s.close);
  const triage = w.roleJob('pm');
  w.splitTask();
  w.s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  assert.equal(w.claim(), null);
  assert.deepEqual(w.roleNames(), ['pm'], 'no split job was made');
  w.done(triage);
  assert.equal(roleOf(w.claim()), 'split', 'the split was only waiting for the engineer');
});

test('a building task holds back the triage, split and lead jobs, and then the first of them starts when it is done', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("UPDATE tasks SET stage='building' WHERE id='N-1'").run();
  w.triageTask(); w.splitTask(); w.leadDue();
  assert.equal(w.claim(), null);
  assert.deepEqual(w.roleNames(), [], 'no role job was made');
  w.s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  assert.equal(roleOf(w.claim()), 'lead', 'the lead was due and only waited for the engineer');
});

test('a lead, a triage and a split job add up to three engineers and hold back a build until one is done', (t) => {
  const w = world(3); t.after(w.s.close);
  w.roleJob('lead');
  const triage = w.roleJob('pm', 'queued');
  w.roleJob('split', 'queued');
  assert.equal(w.claim(), null);
  assert.equal(w.jobs("kind='build'").length, 0, 'no build job was made');
  assert.equal(w.phase().phase, 'waiting_slot');
  assert.match(w.phase().cause_tech, /3 of 3 busy/);
  w.done(triage);
  const job = w.claim();
  assert.ok(job); assert.equal(job.payload.kind, 'build');
  assert.equal(w.jobs("kind='build'").length, 1);
});
