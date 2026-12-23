// A person who looks around on every change, or after some merges, and whose run brought no answer is asked again after a
// pause, so that a change never goes unchecked. Driven directly with a fixed clock, like engine-look-job.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { createJob, leaseJob } from '../server/engine/jobs.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { LOOK_JOBS, dueLookers } from '../server/engine/look-job.ts';
import { finishWork } from '../server/engine/report.ts';
import { placePerson } from '../server/engine/team.ts';
import { ENV_FAILED_CAP } from '../shared/flow.ts';
import { PERSON_TEMPLATES } from '../shared/presets.ts';
import type { ClaimedJob, FinishRequest, LookPayload } from '../shared/runner-api.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const WAIT = 30 * MINUTE;
const DAY = 24 * HOUR;

const ANSWER: FinishRequest = { result: { outcome: 'ok', answer: { findings_found: [] } } };

type End = 'limit' | 'env_failed' | 'failed job' | 'lost lease';
const ENDS: End[] = ['limit', 'env_failed', 'failed job', 'lost lease'];
const SCHEDULES: [string, string, number | null][] = [
  ['every_change', 'security-auditor', null],
  ['every_n_merges', 'qa-tester', 2],
];

/** A running loop on one machine with one working engineer. Nothing is merged yet, so nobody who runs on changes is due. */
function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { engineersMax: 2 });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  s.db.prepare('UPDATE machines SET engineer_slots=3').run();
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-standard', tier: 'standard', label: 'S' }, { id: 'model-strong', tier: 'strong', label: 'B' }]), c.now);

  const person = (template: string, over: { id?: string; runs?: string; runs_arg?: number | null; project?: string } = {}) => {
    const t = PERSON_TEMPLATES[template]!;
    const id = over.id ?? `who-${template}`;
    s.db.prepare(`INSERT INTO people (id, project_id, template, name, job_line, instructions, may, runs, runs_arg, working, provider_id, model_tier, effort)
      VALUES (?,?,?,?,?,?,?,?,?,1,'v1',?,?)`)
      .run(id, over.project ?? 'p1', template, t.name, t.job_line, t.instructions, t.may, over.runs ?? t.runs,
        over.runs_arg === undefined ? t.runs_arg ?? null : over.runs_arg, t.model_tier, t.effort);
    placePerson(s.db, id);
    return id;
  };
  person('engineer');
  c.tick(5000);

  const claim = () => claimWork(ctx, m.machine_id, SLOTS);
  const due = () => dueLookers(s.db, 'p1', c.now).map((p) => p.id);
  const lookJobs = () => all<any>(s.db, `SELECT * FROM jobs WHERE ${LOOK_JOBS} ORDER BY created_at, rowid`);
  /** A merge on the main line, now. */
  const merge = (file = 'web/src/bar.tsx') => {
    const { seq } = one<{ seq: number }>(s.db, 'SELECT max(max(seq), 101) + 1 AS seq FROM tasks');
    const id = `N-${seq}`;
    c.tick(1);
    addTask(s.db, id, seq, { stage: 'merged', title: `Merged ${id}` });
    s.db.prepare('UPDATE tasks SET merged_at=?, stage_since=? WHERE id=?').run(c.now, c.now, id);
    s.db.prepare("INSERT INTO attempts (id, task_id, n, started_at, outcome, files_changed) VALUES (?,?,1,?,'merged',?)").run(`a-${id}`, id, c.now, JSON.stringify([file]));
    s.db.prepare("INSERT INTO events (id, at, project_id, task_id, actor_kind, kind, text_code, text_tech, text_plain, data) VALUES (?,?,'p1',?,'system','merged','m','m','m','{}')")
      .run(`e-${id}`, c.now, id);
    c.tick(1);
  };
  /** Ends a job that was handed out, in one of the ways there are. */
  const end = (job: ClaimedJob, how: End | 'answer') => {
    if (how === 'lost lease') { c.tick(ctx.leaseMs + 1); expireLeases(ctx); return; }
    c.tick(1);
    const body: Record<Exclude<End, 'lost lease'> | 'answer', FinishRequest> = {
      limit: { result: { outcome: 'limit', limit: { window: 'five_hour', tech: 'limit' } } },
      env_failed: { result: { outcome: 'env_failed', detail: 'no disk' } },
      'failed job': { error: 'the machine fell over' },
      answer: ANSWER,
    };
    finishWork(ctx, m.machine_id, job.id, body[how]);
  };
  /** Claims the look job that is due now and ends it; returns when it was made. */
  const run = (how: End | 'answer') => {
    const made = c.now;
    const job = claim();
    assert.ok(job, `a job was handed out (${how})`);
    end(job, how);
    return made;
  };
  /** Nobody is due one millisecond before `wait` has passed since `made`; the person is due at `wait`, where the clock stays. */
  const dueAfter = (made: number, wait: number, id: string, label: string) => {
    c.now = made + wait - 1;
    assert.deepEqual(due(), [], `${label}: too early`);
    c.tick(1);
    assert.deepEqual(due(), [id], `${label}: due`);
  };
  return { s, c, ctx, m, person, claim, due, lookJobs, merge, end, run, dueAfter };
}

test('after a run without an answer the person is asked again in 30 minutes, about everything since the last answer', (t) => {
  for (const [runs, template, arg] of SCHEDULES) {
    for (const how of ENDS) {
      const w = world(); t.after(w.s.close);
      const id = w.person(template, { runs, runs_arg: arg });
      w.merge('old.ts'); w.merge('old-too.ts');
      w.run('answer');
      w.merge('a.ts'); w.merge('b.ts');
      const made = w.run(how);
      w.dueAfter(made, WAIT, id, `${runs}, ${how}`);
      const job = w.claim();
      assert.ok(job);
      assert.deepEqual((job.payload as unknown as LookPayload).files, ['b.ts', 'a.ts'], `${runs}, ${how}`);
    }
  }
});

test('after some merges: too few since the last answer is not due, however long ago the run failed', (t) => {
  const w = world(); t.after(w.s.close);
  const id = w.person('qa-tester', { runs_arg: 3 });
  w.merge(); w.merge(); w.merge();
  w.run('answer');
  w.merge(); w.merge();
  // A run made while their loop still woke more often.
  const often = (n: number) => w.s.db.prepare('UPDATE loops SET wakes_arg=? WHERE id=(SELECT loop_id FROM people WHERE id=?)').run(n, id);
  often(2);
  w.run('env_failed');
  often(3);
  w.c.tick(2 * DAY);
  assert.deepEqual(w.due(), []);
});

test('after three failures in a row the next try waits a day, and a new change still asks at once', (t) => {
  assert.equal(ENV_FAILED_CAP, 3);
  for (const [runs, template, arg] of SCHEDULES) {
    const w = world(); t.after(w.s.close);
    const id = w.person(template, { runs, runs_arg: arg });
    w.merge(); w.merge();
    for (const how of ['env_failed', 'failed job'] as const) w.dueAfter(w.run(how), WAIT, id, `${runs}, ${how}`);
    const third = w.run('lost lease');
    w.c.now = third + WAIT;
    assert.deepEqual(w.due(), [], `${runs}: no longer after 30 minutes`);
    w.dueAfter(third, DAY, id, `${runs}, third`);
    w.dueAfter(w.run('env_failed'), DAY, id, `${runs}, fourth`);

    w.run('env_failed');
    assert.deepEqual(w.due(), []);
    w.merge(); w.merge();
    assert.deepEqual(w.due(), [id], `${runs}: new changes`);
  }
});

test('a usage limit neither counts nor ends the row, and an answer ends it', (t) => {
  const w = world(); t.after(w.s.close);
  const id = w.person('security-auditor');
  w.merge();
  for (const how of ['env_failed', 'limit', 'env_failed', 'limit'] as const) w.dueAfter(w.run(how), WAIT, id, `two failures and ${how}`);
  w.dueAfter(w.run('env_failed'), DAY, id, 'the third failure, with limits between');
  w.dueAfter(w.run('limit'), DAY, id, 'a limit after three failures');

  w.run('answer');
  w.merge();
  for (const n of [1, 2]) w.dueAfter(w.run('env_failed'), WAIT, id, `failure ${n} after an answer`);
});

test('after an answer there is no second run without a new change', (t) => {
  for (const [runs, template, arg] of SCHEDULES) {
    const w = world(); t.after(w.s.close);
    const id = w.person(template, { runs, runs_arg: arg });
    w.merge(); w.merge();
    w.dueAfter(w.run('env_failed'), WAIT, id, runs);
    w.run('answer');
    for (const later of [WAIT, DAY, 7 * DAY]) {
      w.c.tick(later);
      assert.deepEqual(w.due(), [], runs);
    }
    assert.equal(w.lookJobs().length, 2, runs);
  }
});

test('a person whose only run ever failed is asked again; one who never ran with nothing merged is not due', (t) => {
  const w = world(); t.after(w.s.close);
  const id = w.person('security-auditor');
  w.c.tick(2 * DAY);
  assert.deepEqual(w.due(), [], 'never ran, nothing merged');
  w.merge();
  w.dueAfter(w.run('failed job'), WAIT, id, 'the only run failed');
});

test('a look job that is still open never makes its person due again', (t) => {
  const w = world(); t.after(w.s.close);
  w.person('security-auditor');
  w.merge();
  assert.ok(w.claim());
  w.c.tick(2 * DAY);
  assert.deepEqual(w.due(), [], 'leased');
  w.s.db.prepare("UPDATE jobs SET state='queued' WHERE state='leased'").run();
  assert.deepEqual(w.due(), [], 'queued');
});

test("another person's and another project's failures change nothing", (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at) VALUES ('p2','B','Other',?,'development',0)").run(w.m.machine_id);
  const id = w.person('security-auditor');
  w.merge();
  const made = w.run('env_failed');
  // Newer failures of someone else here, and of the same person's name in another project.
  for (const [project, personId] of [['p1', 'who-other'], ['p2', id]] as const) {
    for (let i = 0; i < ENV_FAILED_CAP; i++) {
      w.c.tick(1);
      const job = createJob(w.s.db, { kind: 'role', projectId: project, machineId: w.m.machine_id, payload: { kind: 'role', role_name: 'look', person_id: personId } }, w.c.now);
      leaseJob(w.s.db, job, w.c.now, w.ctx.leaseMs);
      w.s.db.prepare("UPDATE jobs SET state='failed', ended_at=? WHERE id=?").run(w.c.now, job);
    }
  }
  w.dueAfter(made, WAIT, id, 'still one failure of their own');
});

test('a damaged stored result does not throw', (t) => {
  for (const result of ['null', '5', '"nothing"', '[0]', '{"outcome":7}', null]) {
    for (const state of ['done', 'failed', 'lost']) {
      const w = world(); t.after(w.s.close);
      const id = w.person('security-auditor');
      w.merge();
      for (let i = 0; i < ENV_FAILED_CAP; i++) { w.run('env_failed'); w.c.tick(WAIT); }
      w.s.db.prepare(`UPDATE jobs SET state=?, result=? WHERE ${LOOK_JOBS}`).run(state, result);
      w.c.tick(2 * DAY);
      // A run stored as done with such a result counts as an answer; a failed or lost one does not.
      assert.deepEqual(w.due(), state === 'done' ? [] : [id], `${state}, ${result}`);
    }
  }
});
