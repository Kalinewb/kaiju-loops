// The owner can lower a machine's slots (Loops page). The engine respects the stored value, whatever a runner's request says it
// has free: with the stored engineer slots used up by leased jobs nothing new is built, and each ready task says it waits for a
// slot (every wait has a cause). Test slots work the same way. Driven directly through claimWork with a fixed clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { createJob } from '../server/engine/jobs.ts';
import { editsKey } from '../server/engine/machines.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

/** A running loop (up to 3 engineers) on a machine with 2 engineer slots and three ready tasks that touch different files. */
function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=2, test_slots=2').run();
  seedProject(s.db, m.machine_id, { engineersMax: 3, files: ['a/**'] });
  s.db.prepare("UPDATE tasks SET stage='ready', title='Show the battery', body='The bar should show the battery.' WHERE id='N-1'").run();
  addTask(s.db, 'N-2', 2, { title: 'Show the clock', body: 'The bar should show the clock.', files: ['b/**'] });
  addTask(s.db, 'N-3', 3, { title: 'Show the date', body: 'The bar should show the date.', files: ['c/**'] });
  c.tick(5000);
  const claim = (req = { free_engineer_slots: 2, free_test_slots: 2 }) => claimWork(ctx, m.machine_id, req);
  const setSlots = (col: 'engineer_slots' | 'test_slots', n: number) => s.db.prepare(`UPDATE machines SET ${col}=?`).run(n);
  const jobs = (where: string) => all<any>(s.db, `SELECT * FROM jobs WHERE ${where}`);
  const openPhase = (id: string) => one<any>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', id);
  return { s, c, ctx, m, claim, setSlots, jobs, openPhase };
}

test('lowering the engineer slots below the builds running stops new builds, the third task says it waits for a slot, and raising them starts it', (t) => {
  const w = world(); t.after(w.s.close);
  // (a) two slots, two builds.
  for (const n of [1, 2]) {
    const job = w.claim();
    assert.ok(job, `build ${n} was handed out`);
    assert.equal(job.payload.kind, 'build');
  }
  assert.equal(w.jobs("kind='build'").length, 2);
  assert.equal(w.jobs("kind='build' AND state='leased'").length, 2);
  // The owner lowers the slots; the runner's request still says two are free.
  w.setSlots('engineer_slots', 1);
  w.c.tick(1000);
  assert.equal(w.claim({ free_engineer_slots: 2, free_test_slots: 2 }), null, 'nothing is handed out');
  assert.equal(w.jobs("kind='build'").length, 2, 'no third build job exists');
  assert.equal(one<any>(w.s.db, "SELECT stage FROM tasks WHERE id='N-3'").stage, 'ready');
  // (b) the third task says why it waits.
  const wait = w.openPhase('N-3');
  assert.ok(wait, 'the third task has an open wait');
  assert.equal(wait.phase, 'waiting_slot');
  assert.equal(wait.cause_code, 'waiting_slot');
  assert.match(wait.cause_plain, /Waiting for a free engineer/);
  // Slots lowered below the two builds running: never "2 of 1 busy", all 1 are busy.
  assert.equal(wait.cause_plain, 'Waiting for a free engineer: all 1 are busy.');
  assert.match(wait.cause_tech, /1 of 1 busy/);
  // Asking again changes nothing and keeps the same wait.
  w.c.tick(1000);
  assert.equal(w.claim(), null);
  assert.equal(w.openPhase('N-3').id, wait.id, 'the same wait, not a new one');
  assert.equal(all(w.s.db, "SELECT 1 FROM phases WHERE task_id='N-3' AND ended_at IS NULL").length, 1);
  // (c) three slots: the third task builds.
  w.setSlots('engineer_slots', 3);
  w.c.tick(1000);
  const job = w.claim({ free_engineer_slots: 1, free_test_slots: 2 });
  assert.ok(job, 'the third build was handed out');
  assert.equal(job.payload.kind, 'build');
  assert.equal(w.jobs("kind='build'").length, 3);
  assert.equal(one<any>(w.s.db, "SELECT stage FROM tasks WHERE id='N-3'").stage, 'building');
});

test('slots used up make a task held by the red main line, a reader or the pace keep that wait, not the slot wait', (t) => {
  const w = world(); t.after(w.s.close);
  assert.ok(w.claim());
  assert.ok(w.claim());
  w.setSlots('engineer_slots', 1);
  w.s.db.prepare("UPDATE projects SET red_since=? WHERE id='p1'").run(w.c.now);
  w.c.tick(1000);
  assert.equal(w.claim(), null);
  assert.equal(w.openPhase('N-3').cause_code, 'waiting_red', 'the red main line is the cause, as in a claim with a free slot');
});

test('slots used up keep a reader wait on a task whose person only reads', (t) => {
  const w = world(); t.after(w.s.close);
  assert.ok(w.claim());
  assert.ok(w.claim());
  w.s.db.prepare('INSERT INTO providers (id, kind, name, created_at) VALUES (?,?,?,?)').run('v2', 'openai-compat', 'openai-compat', w.c.now);
  w.s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, sort) VALUES ('e2','p1','engineer','Bo','v2',1)").run();
  w.s.db.prepare("UPDATE tasks SET assignee_person_id='e2' WHERE id='N-3'").run();
  w.s.db.prepare('INSERT INTO settings (key, value) VALUES (?,?)').run(editsKey(w.m.machine_id, 'openai-compat'), '0');
  w.setSlots('engineer_slots', 1);
  w.c.tick(1000);
  assert.equal(w.claim(), null);
  assert.equal(w.openPhase('N-3').cause_code, 'waiting_reader', 'the reader is the cause, not the slot');
});

test('slots used up keep the pace wait of a loop whose pace holds work', (t) => {
  const w = world(); t.after(w.s.close);
  assert.ok(w.claim());
  assert.ok(w.claim());
  w.s.db.prepare('UPDATE loops SET goal=?, week_share=?').run('five_hour', 100);
  w.s.db.prepare('INSERT OR IGNORE INTO providers (id, kind, name, created_at) VALUES (?,?,?,?)').run('v-claude-code', 'claude-code', 'claude-code', w.c.now);
  w.s.db.prepare('INSERT INTO limit_samples (provider_id, "window", used_pct, resets_at, at) VALUES (?,?,?,?,?)').run('v-claude-code', 'five_hour', 60, T0 + 2.5 * 3_600_000, w.c.now);
  w.setSlots('engineer_slots', 1);
  w.c.tick(1000);
  assert.equal(w.claim(), null);
  assert.equal(w.openPhase('N-3').cause_code, 'waiting_pace', 'the pace is the cause, not the slot');
});

test('a machine with all its test slots in use hands out no checks, batch, bisect or deploy, and a queued checks job stays queued', (t) => {
  const w = world(); t.after(w.s.close);
  // (d) one leased checks job, test slots lowered to 1.
  const leased = createJob(w.s.db, { kind: 'checks', projectId: 'p1', taskId: 'N-1', machineId: w.m.machine_id}, w.c.now);
  w.s.db.prepare("UPDATE jobs SET state='leased', lease_until=? WHERE id=?").run(w.c.now + w.ctx.leaseMs, leased);
  const queued = createJob(w.s.db, { kind: 'checks', projectId: 'p1', taskId: 'N-2', machineId: w.m.machine_id}, w.c.now);
  w.setSlots('test_slots', 1);
  w.c.tick(1000);
  assert.equal(w.claim({ free_engineer_slots: 0, free_test_slots: 2 }), null, 'nothing is handed out');
  assert.equal(one<any>(w.s.db, 'SELECT state FROM jobs WHERE id=?', queued).state, 'queued');
  assert.equal(w.jobs("kind IN ('checks','batch','bisect','deploy') AND state='leased'").length, 1, 'only the first checks job is leased');
  assert.equal(w.jobs("kind IN ('batch','bisect','deploy')").length, 0, 'no batch, bisect or deploy job was made');
});
