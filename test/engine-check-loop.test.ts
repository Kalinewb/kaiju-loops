// A checking loop (job 'check') looks around and reports: its own rule says when, not the schedules of its people. Driven
// directly with a fixed clock, like engine-look-job.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { createJob } from '../server/engine/jobs.ts';
import { LOOK_JOBS, LOOK_OVERDUE_MS, dueLookers } from '../server/engine/look-job.ts';
import { finishWork } from '../server/engine/report.ts';
import { placePerson } from '../server/engine/team.ts';
import { PERSON_TEMPLATES } from '../shared/presets.ts';
import type { ClaimedJob, FinishRequest, JobPayload } from '../shared/runner-api.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const finding = (title: string) => ({ title, description: 'The bar is cut off.', where: 'web/src/bar.tsx', severity: 'high' });
const ok = (...list: unknown[]): FinishRequest => ({ result: { outcome: 'ok', answer: { findings_found: list } } });
const EMPTY = ok();

interface PersonOver { id?: string; may?: string; runs?: string; runs_arg?: number | null; loop?: string | null }
interface Options { wakes?: string; wakesArg?: number | null; build?: string; check?: string; engineersMax?: number; ready?: number }

/**
 * One machine and one project with a Build loop and a checking loop 'c1' (both running unless said otherwise), and one
 * engineer of the Build loop. Nothing is ready unless `ready` says how many tasks are. People are added with `person`, to
 * the checking loop unless `loop` is null (the Build loop).
 */
function world(o: Options = {}) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { engineersMax: o.engineersMax ?? 2 });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  s.db.prepare("UPDATE loops SET state=? WHERE id='p1'").run(o.build ?? 'running');
  s.db.prepare("INSERT INTO loops (id, project_id, name, job, state, wakes, wakes_arg, engineers_max, started_at, sort) VALUES ('c1','p1','Check','check',?,?,?,0,?,1)")
    .run(o.check ?? 'running', o.wakes ?? 'daily', o.wakesArg ?? null, c.now);
  s.db.prepare('UPDATE machines SET engineer_slots=20').run();
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-standard', tier: 'standard', label: 'S' }, { id: 'model-strong', tier: 'strong', label: 'B' }]), c.now);

  const person = (template: string, over: PersonOver = {}) => {
    const t = PERSON_TEMPLATES[template]!;
    const id = over.id ?? `who-${template}`;
    s.db.prepare(`INSERT INTO people (id, project_id, loop_id, template, name, job_line, instructions, may, runs, runs_arg, working, provider_id, model_tier, effort)
      VALUES (?,'p1',?,?,?,?,?,?,?,?,1,'v1',?,?)`)
      .run(id, over.loop === undefined ? 'c1' : over.loop, template, t.name, t.job_line, t.instructions, over.may ?? t.may, over.runs ?? t.runs,
        over.runs_arg === undefined ? t.runs_arg ?? null : over.runs_arg, t.model_tier, t.effort);
    return id;
  };
  person('engineer', { loop: null });
  for (let i = 0; i < (o.ready ?? 0); i++) addTask(s.db, `N-${i + 2}`, i + 2, { files: [`part-${i}/**`] });
  c.tick(5000);

  const claim = () => claimWork(ctx, m.machine_id, SLOTS);
  const finish = (job: { id: string }, body: FinishRequest) => finishWork(ctx, m.machine_id, job.id, body);
  const due = () => dueLookers(s.db, 'p1', c.now).map((p) => p.id);
  const lookJobs = () => all<{ state: string; result: string }>(s.db, `SELECT * FROM jobs WHERE ${LOOK_JOBS} ORDER BY created_at, rowid`);
  /** Merges on the main line, now. */
  const merge = (count = 1) => {
    for (let i = 0; i < count; i++) {
      const { seq } = one<{ seq: number }>(s.db, 'SELECT max(max(seq), 101) + 1 AS seq FROM tasks');
      const id = `N-${seq}`;
      c.tick(1);
      addTask(s.db, id, seq, { stage: 'merged', title: `Merged ${id}` });
      s.db.prepare('UPDATE tasks SET merged_at=?, stage_since=? WHERE id=?').run(c.now, c.now, id);
      s.db.prepare("INSERT INTO events (id, at, project_id, task_id, actor_kind, kind, text_code, text_tech, text_plain, data) VALUES (?,?,'p1',?,'system','merged','m','m','m','{}')")
        .run(`e-${id}`, c.now, id);
      c.tick(1);
    }
  };
  /** Claims the look job of this person, and ends it with `body`. */
  const look = (who: string, body: FinishRequest = EMPTY) => {
    const job = claim();
    assert.equal(looker(job), who);
    c.tick(1);
    finish(job!, body);
  };
  const setLoop = (id: 'p1' | 'c1', state: string) => s.db.prepare('UPDATE loops SET state=? WHERE id=?').run(state, id);
  return { s, c, ctx, m, person, claim, finish, due, lookJobs, merge, look, setLoop };
}

/** Who a claimed job asks to look around; 'build' for a build, null for no job. */
function looker(job: ClaimedJob | null): string | null {
  if (!job) return null;
  const p = job.payload as JobPayload;
  return p.kind === 'role' && p.role_name === 'look' ? p.person_id : p.kind;
}

test('a daily loop wakes once a day, whatever its people\'s own schedules say', (t) => {
  for (const [runs, arg] of [['every_minutes', 1], ['on_ask', null], ['always', null], ['every_change', null]] as const) {
    const w = world(); t.after(w.s.close);
    const id = w.person('security-auditor', { runs, runs_arg: arg });
    const made = w.c.now;
    w.look(id);
    w.merge(20);
    w.c.now = made + DAY - 1;
    assert.equal(w.claim(), null, `${runs}: not before a day, whatever was merged`);
    w.c.tick(1);
    w.look(id);
    // Nothing is merged after that look: a day later it looks again all the same.
    w.c.tick(DAY);
    w.look(id);
    assert.equal(w.lookJobs().length, 3);
  }
});

test('a loop that wakes after some merges is due at that many, not before', (t) => {
  const w = world({ wakes: 'every_n_merges', wakesArg: 3 }); t.after(w.s.close);
  const id = w.person('security-auditor', { runs: 'daily' });
  assert.equal(w.claim(), null);
  w.merge(2);
  assert.equal(w.claim(), null);
  w.merge();
  w.look(id);
  w.c.tick(3 * DAY);
  w.merge(2);
  assert.equal(w.claim(), null, 'counted from the last look, however long ago');
  w.merge();
  w.look(id);
});

test('a loop that wakes only when asked never wakes by itself', (t) => {
  const w = world({ wakes: 'on_ask' }); t.after(w.s.close);
  w.person('security-auditor', { runs: 'every_minutes', runs_arg: 1 });
  w.merge(20);
  w.c.tick(30 * DAY);
  assert.deepEqual(w.due(), []);
  assert.equal(w.claim(), null);
});

test('it looks while the Build loop is paused, and not while it is stopped itself', (t) => {
  const w = world({ build: 'stopped' }); t.after(w.s.close);
  const id = w.person('security-auditor', { runs: 'every_minutes', runs_arg: 1 });
  for (const state of ['stopped', 'stopping', 'setting_up']) {
    w.setLoop('c1', state);
    assert.deepEqual(w.due(), [], state);
    assert.equal(w.claim(), null, state);
    w.setLoop('p1', 'running');
    assert.equal(w.claim(), null, `${state}, with the Build loop running: its people have no schedule of their own`);
    w.setLoop('p1', 'stopped');
  }
  w.setLoop('c1', 'running');
  w.look(id);
});

test('two people each look once per wake, one at a time, whatever the loop\'s number of engineers', (t) => {
  const w = world(); t.after(w.s.close);
  const a = w.person('security-auditor');
  const b = w.person('polish-auditor');
  const first = w.claim();
  assert.ok(first);
  assert.equal(w.claim(), null, 'one look job at a time for a project');
  w.c.tick(1);
  w.finish(first, EMPTY);
  const second = w.claim();
  assert.deepEqual([looker(first), looker(second)].sort(), [b, a].sort());
  w.c.tick(1);
  w.finish(second!, EMPTY);
  assert.equal(w.claim(), null);
  w.c.tick(DAY);
  const again = [w.claim()];
  w.finish(again[0]!, EMPTY);
  again.push(w.claim());
  assert.deepEqual(again.map(looker).sort(), [b, a].sort());
});

test('an answer that found something becomes tasks of the project, to be sorted', (t) => {
  const w = world({ build: 'stopped' }); t.after(w.s.close);
  const id = w.person('security-auditor', { may: 'tasks' });
  w.look(id, ok(finding('A password is in the code')));
  assert.deepEqual(all<object>(w.s.db, "SELECT project_id, stage, source, title FROM tasks WHERE stage='triage'").map((x) => ({ ...x })),
    [{ project_id: 'p1', stage: 'triage', source: 'auditor', title: 'A password is in the code' }]);
});

test('an answer that found nothing is recorded as done and is not tried again before the next wake', (t) => {
  const w = world({ wakes: 'every_change' }); t.after(w.s.close);
  const id = w.person('security-auditor');
  w.merge();
  w.look(id, EMPTY);
  const [job] = w.lookJobs();
  assert.equal(job!.state, 'done');
  assert.equal((JSON.parse(job!.result) as { found: number }).found, 0);
  for (const wait of [31 * MINUTE, DAY, 7 * DAY]) {
    w.c.tick(wait);
    assert.equal(w.claim(), null);
  }
  w.merge();
  w.look(id);
});

test('a usage limit and a failed run are asked again as for anyone who looks on changes', (t) => {
  const failures: FinishRequest[] = [
    { result: { outcome: 'limit', limit: { window: 'five_hour', tech: 'limit' } } },
    { result: { outcome: 'env_failed', detail: 'no disk' } },
    { error: 'the machine fell over' },
  ];
  for (const body of failures) {
    const w = world({ wakes: 'every_change' }); t.after(w.s.close);
    const id = w.person('security-auditor');
    w.merge();
    const made = w.c.now;
    w.look(id, body);
    w.c.now = made + 30 * MINUTE - 1;
    assert.deepEqual(w.due(), [], JSON.stringify(body));
    w.c.tick(1);
    assert.deepEqual(w.due(), [id], JSON.stringify(body));
  }
  const daily = world(); t.after(daily.s.close);
  const id = daily.person('security-auditor');
  const made = daily.c.now;
  daily.look(id, { error: 'the machine fell over' });
  daily.c.now = made + DAY - 1;
  assert.deepEqual(daily.due(), []);
  daily.c.tick(1);
  assert.deepEqual(daily.due(), [id]);
});

test("the team's own checking loop looks as the Build loop's people did, and goes on when it is paused", (t) => {
  const w = world({ wakes: 'on_ask' }); t.after(w.s.close);
  const id = w.person('security-auditor', { loop: null, runs: 'daily' });
  assert.equal(placePerson(w.s.db, id), true);
  w.look(id);
  w.c.tick(2 * DAY);
  assert.deepEqual(w.due(), [], 'nothing merged since the last look');
  w.merge();
  w.look(id);
  w.c.tick(2 * DAY);
  w.setLoop('p1', 'stopped');
  w.look(id);
});

test('a person who may change code gets no look job', (t) => {
  const w = world(); t.after(w.s.close);
  w.person('security-auditor', { may: 'code' });
  w.c.tick(2 * DAY);
  assert.deepEqual(w.due(), []);
  assert.equal(w.claim(), null);
});

test('with tasks always waiting, a person due for 13 hours looks once, before the next build', (t) => {
  const w = world({ ready: 12, engineersMax: 20 }); t.after(w.s.close);
  w.s.db.prepare("UPDATE loops SET goal='full' WHERE id='p1'").run();
  const id = w.person('security-auditor');
  const woke = w.c.now;
  assert.equal(looker(w.claim()), 'build');
  w.c.now = woke + LOOK_OVERDUE_MS - HOUR;
  assert.equal(looker(w.claim()), 'build', 'not overdue yet');
  w.c.now = woke + 13 * HOUR;
  w.look(id);
  assert.equal(looker(w.claim()), 'build');
  assert.equal(looker(w.claim()), 'build');
  // The next wake is a day after that look, and it waits its turn again for 12 hours.
  w.c.tick(DAY + HOUR);
  assert.equal(looker(w.claim()), 'build');
  w.c.tick(12 * HOUR);
  w.look(id);
  assert.equal(looker(w.claim()), 'build');
});

test('a loop that counts merges is overdue 12 hours after the merge that woke it', (t) => {
  const w = world({ wakes: 'every_n_merges', wakesArg: 2, ready: 6, engineersMax: 20 }); t.after(w.s.close);
  w.s.db.prepare("UPDATE loops SET goal='full' WHERE id='p1'").run();
  const id = w.person('security-auditor');
  w.c.tick(2 * DAY);
  w.merge();
  w.c.tick(2 * DAY);
  w.merge();
  w.c.tick(HOUR);
  assert.equal(looker(w.claim()), 'build', 'due for one hour only');
  w.c.tick(12 * HOUR);
  w.look(id);
});

test('a loop started again has not kept anyone waiting while it was stopped', (t) => {
  const w = world({ ready: 3, engineersMax: 20 }); t.after(w.s.close);
  w.s.db.prepare("UPDATE loops SET goal='full' WHERE id='p1'").run();
  w.person('security-auditor');
  w.c.tick(3 * DAY);
  w.s.db.prepare("UPDATE loops SET started_at=? WHERE id='c1'").run(w.c.now - HOUR);
  assert.equal(looker(w.claim()), 'build');
});

test('a check loop\'s look takes no engineer of the Build loop', (t) => {
  const w = world({ ready: 2, engineersMax: 1 }); t.after(w.s.close);
  w.person('security-auditor');
  w.c.tick(13 * HOUR);
  assert.equal(looker(w.claim()), 'who-security-auditor');
  assert.equal(looker(w.claim()), 'build', 'the one engineer of the Build loop is still free');
});

test('a look that is open for a Build loop person makes the checking loop wait', (t) => {
  const w = world(); t.after(w.s.close);
  const id = w.person('security-auditor');
  createJob(w.s.db, { kind: 'role', projectId: 'p1', machineId: w.m.machine_id, payload: { kind: 'role', role_name: 'look', person_id: 'someone' } }, w.c.now);
  assert.deepEqual(w.due(), [id]);
  assert.equal(w.claim(), null);
});
