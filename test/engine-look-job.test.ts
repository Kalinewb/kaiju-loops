// Auditors, testers and the feature designer of a team are given a look job when their checking loop wakes them, and what they
// report becomes tasks or ideas. Driven directly with a fixed clock, like the lead and the goals jobs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { busyEngineers } from '../server/engine/busy.ts';
import { claimWork } from '../server/engine/claim.ts';
import { createJob } from '../server/engine/jobs.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { LOOK_JOBS, dueLookers, openLookJobs } from '../server/engine/look-job.ts';
import { finishWork, storeEvents } from '../server/engine/report.ts';
import { FINDINGS_SCHEMA } from '../server/engine/roles/findings.ts';
import { addPeopleOfPreset, intoCheckLoops, placePerson } from '../server/engine/team.ts';
import { PERSON_TEMPLATES } from '../shared/presets.ts';
import type { ClaimedJob, FinishRequest, JobPayload, LookPayload } from '../shared/runner-api.ts';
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

interface PersonOver { id?: string; may?: string; runs?: string; runs_arg?: number | null; working?: number; provider?: string }

/**
 * A running loop on one machine whose only task, N-1, is merged before anyone looked (`ready` leaves it ready). Unless
 * `engineers` is false, one working engineer may change code. People are added with `person`; one who only looks around
 * goes into the team's checking loop for their rule, as the app puts them there.
 */
function world(o: { ready?: boolean; engineers?: boolean; engineersMax?: number } = {}) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { engineersMax: o.engineersMax ?? 2 });
  s.db.prepare("UPDATE tasks SET title='Show the battery', stage=?, merged_at=? WHERE id='N-1'").run(o.ready ? 'ready' : 'merged', o.ready ? null : c.now);
  s.db.prepare('UPDATE machines SET engineer_slots=3').run();
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-standard', tier: 'standard', label: 'S' }, { id: 'model-strong', tier: 'strong', label: 'B' }]), c.now);
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v2','codex-cli','Codex','[]',?)").run(c.now);

  const person = (template: string, over: PersonOver = {}) => {
    const t = PERSON_TEMPLATES[template] ?? PERSON_TEMPLATES['polish-auditor']!;
    const id = over.id ?? `who-${template || 'own'}`;
    s.db.prepare(`INSERT INTO people (id, project_id, template, name, job_line, instructions, may, runs, runs_arg, working, provider_id, model_tier, effort)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, 'p1', template, t.name, t.job_line, t.instructions, over.may ?? t.may, over.runs ?? t.runs,
        over.runs_arg === undefined ? t.runs_arg ?? null : over.runs_arg, over.working ?? 1, over.provider ?? 'v1', t.model_tier, t.effort);
    placePerson(s.db, id);
    return id;
  };
  if (o.engineers !== false) person('engineer');
  c.tick(5000);

  const claim = () => claimWork(ctx, m.machine_id, SLOTS);
  const finish = (job: { id: string }, body: FinishRequest) => finishWork(ctx, m.machine_id, job.id, body);
  const due = () => dueLookers(s.db, 'p1', c.now).map((p) => p.id);
  const lookJobs = () => all<any>(s.db, `SELECT * FROM jobs WHERE ${LOOK_JOBS} ORDER BY created_at, rowid`);
  const result = (id: string) => JSON.parse(one<any>(s.db, 'SELECT result FROM jobs WHERE id=?', id).result);
  /** A merge on the main line, now. */
  const merge = (files: string[] = ['web/src/bar.tsx']) => {
    // Numbers from 102, well clear of the tasks the tests add themselves.
    const { seq } = one<{ seq: number }>(s.db, 'SELECT max(max(seq), 101) + 1 AS seq FROM tasks');
    const id = `N-${seq}`;
    c.tick(1);
    addTask(s.db, id, seq, { stage: 'merged', title: `Merged ${id}` });
    s.db.prepare('UPDATE tasks SET merged_at=?, stage_since=? WHERE id=?').run(c.now, c.now, id);
    s.db.prepare("INSERT INTO attempts (id, task_id, n, started_at, outcome, files_changed) VALUES (?,?,1,?,'merged',?)").run(`a-${id}`, id, c.now, JSON.stringify(files));
    s.db.prepare("INSERT INTO events (id, at, project_id, task_id, actor_kind, kind, text_code, text_tech, text_plain, data) VALUES (?,?,'p1',?,'system','merged','m','m','m','{}')")
      .run(`e-${id}`, c.now, id);
    c.tick(1);
  };
  /** A look job of this person that ended `ago` milliseconds ago, with this result. */
  const ran = (personId: string, ago: number, o2: { state?: string; result?: string | null } = {}) => {
    const id = createJob(s.db, { kind: 'role', projectId: 'p1', machineId: m.machine_id, payload: { kind: 'role', role_name: 'look', person_id: personId } }, c.now - ago);
    s.db.prepare('UPDATE jobs SET state=?, ended_at=?, result=? WHERE id=?')
      .run(o2.state ?? 'done', c.now - ago, o2.result === undefined ? JSON.stringify({ outcome: 'ok', found: 1 }) : o2.result, id);
  };
  /** Every row an answer may write. */
  const written = () => JSON.stringify(['tasks', 'ideas', 'events', 'changes', 'phases'].map((table) => all(s.db, `SELECT * FROM ${table} ORDER BY 1, 2`)));
  return { s, c, ctx, m, person, claim, finish, due, lookJobs, result, merge, ran, written };
}
type W = ReturnType<typeof world>;
const must = (job: ClaimedJob | null): ClaimedJob => { assert.ok(job, 'a job was handed out'); return job; };
const look = (job: ClaimedJob | null): LookPayload => {
  const p = must(job).payload as JobPayload;
  assert.equal(p.kind === 'role' && p.role_name, 'look');
  return p as LookPayload;
};

test('a claim hands a due auditor a job with no task, and a good answer makes tasks to sort', (t) => {
  const w = world(); t.after(w.s.close);
  w.person('security-auditor');
  w.merge();
  const job = must(w.claim());
  const p = look(job);
  assert.equal('task' in p, false, 'looking around has no task');
  assert.equal(p.person_id, 'who-security-auditor');
  assert.equal(p.project.key, 'N');
  assert.deepEqual(p.schema, FINDINGS_SCHEMA);
  assert.match(p.prompt, /"your_job": "Check every change for security problems/);
  assert.match(p.prompt, /Show the battery/);
  assert.deepEqual(p.role, { provider_kind: 'claude-code', model: 'model-strong', tier: 'strong', effort: 'high' });
  assert.equal(p.instructions, PERSON_TEMPLATES['security-auditor']!.instructions);
  assert.deepEqual(p.files, [], 'a first look has no "since"');
  assert.ok(p.max_seconds > 0 && p.max_usd !== null && p.max_usd > 0);
  const [row] = w.lookJobs();
  assert.equal(row.state, 'leased'); assert.equal(row.task_id, null); assert.equal(row.attempt_id, null); assert.equal(row.machine_id, w.m.machine_id);

  w.ctx.seen.length = 0;
  assert.deepEqual(w.finish(job, ok(finding('A password is in the code'), finding('Anyone can delete a task'))), { ok: true, ignored: false });
  assert.deepEqual(all<any>(w.s.db, "SELECT id, stage, source, kind, severity FROM tasks WHERE stage='triage' ORDER BY seq").map((x) => ({ ...x })), [
    { id: 'N-103', stage: 'triage', source: 'auditor', kind: 'audit', severity: 'high' },
    { id: 'N-104', stage: 'triage', source: 'auditor', kind: 'audit', severity: 'high' },
  ]);
  assert.equal(w.result(job.id).found, 2);
  assert.equal(one<any>(w.s.db, "SELECT actor_id FROM events WHERE text_code='findings_tasks'").actor_id, 'who-security-auditor');
  assert.equal(all(w.s.db, "SELECT 1 FROM changes WHERE table_name='found_task'").length, 2);
  const topics = new Set(w.ctx.seen.map((x) => x.topic));
  assert.ok(topics.has('tasks') && topics.has('events'), 'the open screens are told');
  assert.equal(openLookJobs(w.s.db, 'p1'), 0);
});

test("the feature designer's answer makes ideas, and the cost of a run is stored under the person", (t) => {
  const w = world(); t.after(w.s.close);
  w.person('feature-designer');
  const job = must(w.claim());
  storeEvents(w.ctx, w.m.machine_id, job.id, [{
    id: crypto.randomUUID(), kind: 'model_run',
    data: { role: 'look', provider_kind: 'claude-code', model_id: 'model-strong', effort: 'medium', started_at: 1, ended_at: 2, cost_usd: 0.5, cost_estimated: false, tokens_in: 1, tokens_out: 1, tokens_cache: null, state: 'ok' },
  }]);
  w.finish(job, ok(finding('Show the time left')));
  const ideas = all<any>(w.s.db, 'SELECT * FROM ideas');
  assert.equal(ideas.length, 1); assert.equal(ideas[0].state, 'new'); assert.match(ideas[0].text, /^Show the time left\n/);
  assert.equal(all(w.s.db, "SELECT 1 FROM tasks WHERE stage='triage'").length, 0);
  const run = one<any>(w.s.db, 'SELECT * FROM model_runs');
  assert.equal(run.role, 'look'); assert.equal(run.person_id, 'who-feature-designer'); assert.equal(run.provider_id, 'v1');
  assert.equal(run.cost_usd, 0.5); assert.equal(run.task_id, null);
});

test('a later look is told what was merged since the last one, newest first', (t) => {
  const w = world(); t.after(w.s.close);
  w.person('security-auditor');
  w.merge(['old.ts']);
  const first = must(w.claim());
  w.c.tick(MINUTE);
  w.finish(first, EMPTY);
  w.merge(['a.ts', 'b.ts']);
  w.merge(['c.ts', 'a.ts']);
  const p = look(w.claim());
  assert.deepEqual(p.files, ['c.ts', 'a.ts', 'b.ts']);
  assert.ok(!p.prompt.includes('old.ts') && p.prompt.includes('b.ts'));
});

test('a run that brought no answer looked at nothing: what was merged before it is still named', (t) => {
  const w = world(); t.after(w.s.close);
  const id = w.person('security-auditor');
  w.ran(id, HOUR);
  w.merge(['seen-by-nobody.ts']);
  w.ran(id, 0, { state: 'done', result: JSON.stringify({ outcome: 'env_failed' }) });
  w.merge(['new.ts']);
  assert.deepEqual(look(w.claim()).files, ['new.ts', 'seen-by-nobody.ts']);
});

// ---------- the schedules ----------

test('every so many minutes: due after that long, not before', (t) => {
  for (const [arg, minutes] of [[30, 30], [null, 10]] as const) {
    const w = world(); t.after(w.s.close);
    const id = w.person('polish-auditor', { runs: 'every_minutes', runs_arg: arg });
    assert.deepEqual(w.due(), [id], 'never ran');
    w.ran(id, 0);
    w.c.tick(minutes * MINUTE - 1);
    assert.deepEqual(w.due(), []);
    w.c.tick(1);
    assert.deepEqual(w.due(), [id]);
  }
});

test('on every change: due when something was merged since the last look', (t) => {
  const w = world(); t.after(w.s.close);
  const id = w.person('security-auditor');
  assert.deepEqual(w.due(), [], 'nothing has happened yet');
  w.merge();
  assert.deepEqual(w.due(), [id]);
  w.c.tick(1);
  w.ran(id, 0);
  w.c.tick(2 * DAY);
  assert.deepEqual(w.due(), [], 'nothing since');
  w.merge();
  assert.deepEqual(w.due(), [id]);
});

test('after some merges: due at that many, not before', (t) => {
  const w = world(); t.after(w.s.close);
  const id = w.person('qa-tester', { runs_arg: 3 });
  w.ran(id, 0);
  w.merge(); w.merge();
  w.c.tick(2 * DAY);
  assert.deepEqual(w.due(), []);
  w.merge();
  assert.deepEqual(w.due(), [id]);
});

test('daily: due after a day, and in a project with engineers only when something was merged since', (t) => {
  const w = world(); t.after(w.s.close);
  const id = w.person('performance-auditor');
  assert.deepEqual(w.due(), [id], 'a first look needs no merge');
  w.ran(id, 0);
  w.c.tick(3 * DAY);
  assert.deepEqual(w.due(), [], 'nothing merged since the last run');
  w.merge();
  assert.deepEqual(w.due(), [id]);
  w.ran(id, 0);
  w.merge();
  w.c.tick(DAY - 10);
  assert.deepEqual(w.due(), [], 'a day has not passed');
  w.c.tick(10);
  assert.deepEqual(w.due(), [id]);
});

test('a daily run that brought no answer is asked again after a day, with nothing new merged', (t) => {
  const w = world(); t.after(w.s.close);
  const id = w.person('performance-auditor');
  w.ran(id, 0, { state: 'lost', result: null });
  w.c.tick(DAY - 1);
  assert.deepEqual(w.due(), []);
  w.c.tick(1);
  assert.deepEqual(w.due(), [id]);
});

test('on a low queue and on low ideas: due below 3, 10 minutes apart', (t) => {
  const w = world(); t.after(w.s.close);
  const queue = w.person('polish-auditor', { runs: 'queue_low' });
  const ideas = w.person('feature-designer');
  assert.deepEqual(w.due().sort(), [ideas, queue].sort());
  for (const n of [2, 3, 4]) addTask(w.s.db, `N-${n}`, n);
  for (const n of [1, 2, 3]) w.s.db.prepare("INSERT INTO ideas (id, project_id, text, state, created_at) VALUES (?,'p1','x','new',0)").run(`i${n}`);
  assert.deepEqual(w.due(), []);
  w.s.db.prepare("DELETE FROM tasks WHERE id='N-4'").run();
  w.s.db.prepare("DELETE FROM ideas WHERE id='i3'").run();
  assert.deepEqual(w.due().sort(), [ideas, queue].sort());
  w.ran(queue, 0); w.ran(ideas, 0);
  w.c.tick(10 * MINUTE - 1);
  assert.deepEqual(w.due(), []);
  w.c.tick(1);
  assert.deepEqual(w.due().sort(), [ideas, queue].sort());
});

test('a person who runs always or when asked is never given a look job', (t) => {
  for (const runs of ['always', 'on_ask']) {
    const w = world(); t.after(w.s.close);
    w.person('polish-auditor', { runs });
    w.merge();
    assert.deepEqual(w.due(), [], runs);
    assert.equal(w.claim(), null, runs);
  }
});

test('the Audit only team looks daily without any merge, one at a time', (t) => {
  const w = world({ engineers: false }); t.after(w.s.close);
  w.s.db.prepare("UPDATE tasks SET stage='dropped', merged_at=NULL").run();
  addPeopleOfPreset(w.s.db, 'p1', 'audit-only');
  intoCheckLoops(w.s.db, 'p1');
  const names = () => Object.fromEntries(all<any>(w.s.db, 'SELECT id, template FROM people').map((p) => [p.id, p.template]));
  const asked: string[] = [];
  const round = () => {
    for (let i = 0; i < 3; i++) {
      const job = must(w.claim());
      asked.push(names()[look(job).person_id]);
      assert.equal(w.claim(), null, 'one is open');
      w.c.tick(MINUTE);
      w.finish(job, EMPTY);
    }
    assert.equal(w.claim(), null, 'all have looked today');
  };
  round();
  const team = ['security-auditor', 'accessibility-auditor', 'performance-auditor'];
  assert.deepEqual(asked, team, 'the security auditor runs on every change, which here means daily');
  w.c.tick(DAY);
  round();
  assert.deepEqual(asked, [...team, ...team]);
});

test('with nobody who may change code, "after some merges" means daily too', (t) => {
  const w = world({ engineers: false }); t.after(w.s.close);
  const id = w.person('qa-tester');
  assert.deepEqual(w.due(), [id]);
  w.ran(id, 0);
  w.c.tick(DAY - 1);
  assert.deepEqual(w.due(), []);
  w.c.tick(1);
  assert.deepEqual(w.due(), [id]);
});

test('an engineer who is paused does not count as someone who may change code', (t) => {
  const w = world({ engineers: false }); t.after(w.s.close);
  w.person('engineer', { working: 0 });
  const id = w.person('security-auditor');
  assert.deepEqual(w.due(), [id]);
});

test('after an answer that made nothing the person is not asked until something is merged or a day has passed', (t) => {
  const nothing: [string, FinishRequest][] = [
    ['an empty answer', EMPTY],
    ['only what is there already', ok(finding('Show the battery'))],
    ['a refused answer', { result: { outcome: 'ok', answer: { findings_found: 'all of them' } } }],
    ['no usable answer', { result: { outcome: 'error', detail: 'no data' } }],
  ];
  for (const [name, answer] of nothing) {
    for (const freed of ['a day', 'a merge']) {
      const w = world(); t.after(w.s.close);
      const id = w.person('polish-auditor', { runs: 'every_minutes', runs_arg: 10 });
      const job = must(w.claim());
      const made = w.c.now;
      w.c.tick(MINUTE);
      w.finish(job, answer);
      assert.equal(w.result(job.id).found, 0, name);
      w.c.now = made + HOUR;
      assert.equal(w.claim(), null, `${name}: an hour later`);
      w.c.now = made + DAY - 1;
      assert.deepEqual(w.due(), [], name);
      if (freed === 'a day') w.c.now = made + DAY;
      else { w.c.now = made + HOUR; w.merge(); }
      assert.deepEqual(w.due(), [id], `${name}, ${freed}`);
    }
  }
});

test('an answer that made something does not hold the next run back', (t) => {
  const w = world(); t.after(w.s.close);
  w.person('polish-auditor', { runs: 'every_minutes', runs_arg: 10 });
  const id = look(w.claim()).person_id;
  w.finish(w.lookJobs()[0], ok(finding('The words differ')));
  w.c.tick(10 * MINUTE);
  assert.deepEqual(w.due(), [id]);
});

// ---------- the claim ----------

test('a ready task is claimed before a look job', (t) => {
  const w = world({ ready: true }); t.after(w.s.close);
  w.person('performance-auditor');
  // Their loop has only just started, so they have not waited too long (a checking loop's person goes first after 12 hours).
  w.s.db.prepare("UPDATE loops SET started_at=? WHERE job='check'").run(w.c.now);
  assert.equal(w.due().length, 1);
  assert.equal(must(w.claim()).payload.kind, 'build');
  look(w.claim());
});

test('one look job at a time for a project, also with two claims in a row', (t) => {
  const w = world({ engineers: false, engineersMax: 3 }); t.after(w.s.close);
  w.person('security-auditor'); w.person('performance-auditor');
  look(w.claim());
  assert.equal(w.claim(), null);
  w.c.tick(30 * MINUTE);
  assert.equal(w.claim(), null);
  assert.equal(w.lookJobs().length, 1);
});

test("an open look job takes a slot of the machine, but no engineer of the Build loop", (t) => {
  const w = world({ engineersMax: 1 }); t.after(w.s.close);
  w.person('performance-auditor');
  const job = must(w.claim());
  assert.equal(busyEngineers(w.s.db, 'p1', new Set()), 1);
  assert.equal(busyEngineers(w.s.db, 'p1', new Set(), 'look'), 0);
  addTask(w.s.db, 'N-2', 2);
  assert.equal(must(w.claim()).payload.kind, 'build', 'the one engineer of the Build loop is free');
  w.finish(job, EMPTY);

  const busy = world({ engineersMax: 1 }); t.after(busy.s.close);
  busy.person('performance-auditor');
  addTask(busy.s.db, 'N-2', 2, { stage: 'building' });
  busy.s.db.prepare('UPDATE machines SET engineer_slots=1').run();
  assert.equal(busy.claim(), null, 'every slot of the machine is taken');
});

test('no look job for a stopped loop, a paused person, a sample project or a job that gets its work another way', (t) => {
  const stopped = world(); t.after(stopped.s.close);
  stopped.person('performance-auditor');
  stopped.s.db.prepare("UPDATE loops SET state='stopped'").run();
  assert.equal(stopped.claim(), null);

  const paused = world(); t.after(paused.s.close);
  paused.person('performance-auditor', { working: 0 });
  assert.equal(paused.claim(), null);

  const sample = world(); t.after(sample.s.close);
  sample.person('performance-auditor');
  sample.s.db.prepare("INSERT INTO settings (key, value) VALUES ('sample_data', ?)").run(JSON.stringify({ projects: ['p1'], machines: [], providers: [], live: 'p1' }));
  assert.deepEqual(sample.due(), []);
  assert.equal(sample.claim(), null);

  const others = world({ engineers: false }); t.after(others.s.close);
  for (const template of ['engineer', 'reviewer', 'lead', 'product-manager', 'pm']) others.person(template, { may: 'tasks', runs: 'daily', id: `x-${template}` });
  others.person('docs-writer', { runs: 'daily' }); // may change code
  assert.deepEqual(others.due(), []);
  const own = others.person('', { may: 'read', runs: 'daily' });
  assert.deepEqual(others.due(), [own], 'a job of the owner\'s own making is scheduled like any other');
});

test('a person whose provider is held by a usage limit or by the pace is passed over', (t) => {
  const limit = (w: W, reset: number) => {
    const id = createJob(w.s.db, { kind: 'build', projectId: 'p1', machineId: w.m.machine_id, payload: { kind: 'build', role: { provider_kind: 'claude-code' } } }, w.c.now);
    w.s.db.prepare("UPDATE jobs SET state='done', ended_at=?, result=? WHERE id=?").run(w.c.now, JSON.stringify({ outcome: 'limit', limit: { window: 'five_hour', resets_at: reset, tech: 'limit' } }), id);
  };
  const held = world(); t.after(held.s.close);
  held.person('performance-auditor');
  const reset = held.c.now + HOUR;
  limit(held, reset);
  assert.equal(held.claim(), null);
  held.c.now = reset;
  look(held.claim());

  const paced = world(); t.after(paced.s.close);
  paced.person('performance-auditor');
  paced.s.db.prepare('UPDATE loops SET week_share=0').run();
  paced.s.db.prepare('INSERT INTO limit_samples (provider_id, "window", used_pct, resets_at, at) VALUES (?,?,?,?,?)').run('v1', 'week', 10, paced.c.now + 3 * DAY, paced.c.now);
  assert.equal(paced.claim(), null);

  const other = world(); t.after(other.s.close);
  other.person('performance-auditor');
  other.person('accessibility-auditor', { provider: 'v2' });
  limit(other, other.c.now + HOUR);
  assert.equal(look(other.claim()).person_id, 'who-accessibility-auditor', 'the one whose provider is free still works');
});

// ---------- ends without an answer ----------

test('a limit, a failure and a lost lease write no finding, leave nothing open and are asked again later', (t) => {
  const answer = { findings_found: [finding('Never made')] };
  const cases: [string, FinishRequest | 'lost'][] = [
    ['limit', { result: { outcome: 'limit', limit: { window: 'five_hour', tech: 'limit' }, answer } }],
    ['env_failed', { result: { outcome: 'env_failed', detail: 'no disk', answer } }],
    ['failed job', { error: 'the machine fell over' }],
    ['lost lease', 'lost'],
  ];
  for (const [name, body] of cases) {
    const w = world(); t.after(w.s.close);
    w.person('polish-auditor', { runs: 'every_minutes', runs_arg: 30 });
    const job = must(w.claim());
    const made = w.c.now;
    const before = w.written();
    if (body === 'lost') {
      w.c.tick(w.ctx.leaseMs + MINUTE); expireLeases(w.ctx);
      assert.deepEqual(w.finish(job, ok(finding('Too late'))), { ok: true, ignored: true });
    } else w.finish(job, body);
    assert.equal(w.written(), before, name);
    assert.equal(openLookJobs(w.s.db, 'p1'), 0, name);
    w.c.now = made + 30 * MINUTE;
    look(w.claim());
    assert.equal(w.lookJobs().length, 2, name);
  }
});

test('damaged stored JSON is an unusable answer: nothing is written, nothing throws and nothing stays stuck', (t) => {
  // The job under way has lost the name of its person.
  for (const payload of ['{"kind":"role","role_name":"look"}', '{"kind":"role","role_name":"look","person_id":7}', '{"kind":"role","role_name":"look","person_id":"gone"}']) {
    const w = world(); t.after(w.s.close);
    w.person('performance-auditor');
    const job = must(w.claim());
    w.s.db.prepare('UPDATE jobs SET payload=? WHERE id=?').run(payload, job.id);
    const before = w.written();
    assert.deepEqual(w.finish(job, ok(finding('For nobody'))), { ok: true, ignored: false }, payload);
    assert.equal(w.written(), before, payload);
    assert.equal(w.result(job.id).found, 0, payload);
    assert.equal(openLookJobs(w.s.db, 'p1'), 0, payload);
  }
  // Earlier jobs and merged changes whose stored data is not what it should be.
  for (const result of ['null', '5', '"nothing"', '[0]', '{"found":"1"}', null]) {
    const w = world(); t.after(w.s.close);
    const id = w.person('performance-auditor');
    w.ran(id, 2 * DAY, { result });
    w.merge();
    w.s.db.prepare("UPDATE attempts SET files_changed='{\"no\":1}'").run();
    assert.deepEqual(look(w.claim()).files, [], String(result));
  }
});

// ---------- Undo ----------

test('Undo of a task a scheduled person added works after a server restart, before any new look', (t) => {
  const w = world(); t.after(w.s.close);
  w.person('security-auditor');
  w.merge();
  w.finish(must(w.claim()), ok(finding('A password is in the code')));
  const { id } = one<{ id: string }>(w.s.db, "SELECT id FROM changes WHERE table_name='found_task'");
  assert.equal(all(w.s.db, "SELECT 1 FROM tasks WHERE stage='triage'").length, 1);
  // A new process that loads only what the server loads when it starts, as after a restart.
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    await import(${url('../server/app.ts')});
    const { openData } = await import(${url('../server/db.ts')});
    const { undo } = await import(${url('../server/changes.ts')});
    const db = openData(${JSON.stringify(w.s.dir)}, () => {}, 'test-fingerprint');
    undo(db, ${JSON.stringify(id)});
    db.close();
  `], { stdio: 'pipe' });
  assert.equal(all(w.s.db, "SELECT 1 FROM tasks WHERE stage='triage'").length, 0);
});
