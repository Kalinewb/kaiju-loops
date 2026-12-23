// Usage limits across machines: an OpenAI-compatible provider has one address and key for the whole installation, so its
// limit holds every machine and the wait names it. A command-line provider is signed in on each machine, so its limit
// stays where it was hit (docs/ARCHITECTURE.md section 5).
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const MIN = 60_000;
const RESET = T0 + 90 * MIN; // 11:30
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] };
const limit = (resets_at = RESET): JobResult => ({ outcome: 'limit', files_changed: [], limit: { window: 'five_hour', resets_at, tech: 'said: limit' } });
const noResetTime: JobResult = { outcome: 'limit', files_changed: [], limit: { window: 'five_hour', tech: 'said: limit' } };

const NAMED = { plain: "Waiting for Acme's usage limit to reset at 11:30.", tech: 'provider limit (five_hour) until 11:30 · provider Acme' };
const PLAN = { plain: "Waiting for the AI plan's usage limit to reset at 11:30.", tech: 'provider limit (five_hour) until 11:30' };

/**
 * Two machines, each running a project: machine A has project p1 (tasks N-…), machine B has project p2 (tasks M-…).
 * The providers are two OpenAI-compatible addresses (pv-a "Acme", pv-b "Other") and one Claude Code (pv-cl).
 */
function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c, s.dir);
  const machineA = joinMachine(s.db, 'Laptop').machine_id;
  const machineB = joinMachine(s.db, 'Desktop').machine_id;
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, machineA, { engineersMax: 5, files: ['one'] });
  s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at) VALUES ('p2','M','Second',?,'development',?)").run(machineB, T0);
  s.db.prepare("INSERT INTO loops (project_id, state, max_attempts, engineers_max) VALUES ('p2','running',3,5)").run();
  for (const [id, kind, name, url] of [['pv-a', 'openai-compat', 'Acme', 'http://127.0.0.1:1111/v1'], ['pv-b', 'openai-compat', 'Other', 'http://127.0.0.1:2222/v1'], ['pv-cl', 'claude-code', 'Claude Code', null]] as const) {
    s.db.prepare('INSERT INTO providers (id, kind, name, base_url, models, created_at) VALUES (?,?,?,?,?,?)').run(id, kind, name, url, '[]', T0);
  }
  const person = (projectId: string, id: string, template: string, providerId: string) =>
    s.db.prepare('INSERT INTO people (id, project_id, template, name, provider_id) VALUES (?,?,?,?,?)').run(id, projectId, template, id, providerId);
  let seq = 1;
  /** A ready task of the project, given to the person as the owner does, so that no rule moves it. */
  const task = (projectId: string, id: string, personId: string) => {
    seq += 1;
    addTask(s.db, id, seq, { files: [`f${seq}`] });
    s.db.prepare("UPDATE tasks SET project_id=?, assignee_person_id=?, assign_mode='manual' WHERE id=?").run(projectId, personId, id);
  };
  const claim = (machineId: string) => claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (machineId: string, job: ClaimedJob, result: JobResult) => finishWork(ctx, machineId, job.id, { result });
  /** A task of a person on this provider, built on machine A up to where the build ends; returns the job. */
  const buildOnA = (providerId: string) => {
    person('p1', 'eng-first', 'engineer', providerId);
    task('p1', 'N-2', 'eng-first');
    return claim(machineA)!;
  };
  const hitOnA = (providerId: string, result = limit()) => finish(machineA, buildOnA(providerId), result);
  const wait = (taskId: string) => one<{ cause_code: string; cause_tech: string; cause_plain: string } | undefined>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', taskId);
  const said = (taskId: string) => { const w = wait(taskId); return w && { plain: w.cause_plain, tech: w.cause_tech }; };
  const phases = () => all(s.db, 'SELECT id FROM phases ORDER BY id').length;
  /** Claims until nothing more is handed out, and gives the ids of the tasks that started. */
  const drain = (machineId: string) => {
    const started: string[] = [];
    for (let job = claim(machineId); job; job = claim(machineId)) started.push(job.payload.task!.id);
    return started.sort();
  };
  return { s, c, ctx, machineA, machineB, person, task, claim, finish, buildOnA, hitOnA, wait, said, phases, drain };
}

/** Engineers of project p2 on each provider, each with one task: M-1 on pv-a, M-2 on pv-b, M-3 on Claude Code. */
function onB(w: ReturnType<typeof world>) {
  for (const [n, providerId] of [[1, 'pv-a'], [2, 'pv-b'], [3, 'pv-cl']] as const) {
    w.person('p2', `eng-${providerId}`, 'engineer', providerId);
    w.task('p2', `M-${n}`, `eng-${providerId}`);
  }
}

test('a build limit of an API provider on one machine holds its address on the other until the reset', (t) => {
  const w = world(t);
  w.hitOnA('pv-a');
  onB(w);
  assert.deepEqual(w.drain(w.machineB), ['M-2', 'M-3']);
  assert.equal(w.wait('M-1')?.cause_code, 'waiting_limit');
  w.c.now = RESET - 1;
  assert.equal(w.claim(w.machineB), null);
  w.c.now = RESET;
  assert.equal(w.claim(w.machineB)?.payload.task!.id, 'M-1');
});

test('the limit holds a queued review on the other machine', (t) => {
  const w = world(t);
  const onA = w.buildOnA('pv-a');
  w.person('p2', 'eng-b', 'engineer', 'pv-b');
  w.person('p2', 'rev', 'reviewer', 'pv-a');
  w.task('p2', 'M-1', 'eng-b');
  w.finish(w.machineB, w.claim(w.machineB)!, BUILD_OK);
  const checks = w.claim(w.machineB)!;
  assert.equal(checks.payload.kind, 'checks');
  w.finish(w.machineA, onA, limit());
  w.finish(w.machineB, checks, { outcome: 'passed' });
  assert.equal(w.claim(w.machineB), null);
  assert.deepEqual(w.said('M-1'), NAMED);
  w.c.now = RESET;
  assert.equal(w.claim(w.machineB)?.payload.kind, 'review');
});

test('a limit of a command-line provider stays with its machine', (t) => {
  const w = world(t);
  w.hitOnA('pv-cl');
  onB(w);
  assert.deepEqual(w.drain(w.machineB), ['M-1', 'M-2', 'M-3']);
});

/** A limit on machine A whose job does not tell which provider of its kind it ran on. */
function unknownProvider(w: ReturnType<typeof world>) {
  const job = w.buildOnA('pv-a');
  w.s.db.prepare('UPDATE attempts SET person_id=NULL').run();
  w.s.db.prepare("UPDATE jobs SET payload = json_remove(payload, '$.provider_id', '$.person_id')").run();
  w.finish(w.machineA, job, limit());
}

test('a limit with no known provider holds its kind on the machine that hit it only', (t) => {
  const w = world(t);
  unknownProvider(w);
  onB(w);
  assert.deepEqual(w.drain(w.machineB), ['M-1', 'M-2', 'M-3']);
  w.person('p1', 'eng-other', 'engineer', 'pv-b');
  w.task('p1', 'N-3', 'eng-other');
  assert.deepEqual(w.drain(w.machineA), []);
  for (const id of ['N-2', 'N-3']) assert.deepEqual(w.said(id), PLAN, id);
});

test('the wait names the API provider, and asking again writes nothing new', (t) => {
  const w = world(t);
  w.hitOnA('pv-a');
  w.task('p1', 'N-3', 'eng-first');
  onB(w);
  w.drain(w.machineB);
  assert.equal(w.claim(w.machineA), null);
  // The task that hit the limit, one behind it on the same machine, and one on the other machine say the same.
  for (const id of ['N-2', 'N-3', 'M-1']) assert.deepEqual(w.said(id), NAMED, id);
  const written = w.phases();
  w.c.tick();
  assert.equal(w.claim(w.machineA), null);
  assert.equal(w.claim(w.machineB), null);
  assert.equal(w.phases(), written);
});

test('the task that hit the limit keeps the name when its person no longer has a provider', (t) => {
  const w = world(t);
  w.hitOnA('pv-a');
  w.s.db.prepare("UPDATE people SET provider_id=NULL WHERE id='eng-first'").run();
  assert.equal(w.claim(w.machineA), null);
  assert.deepEqual(w.said('N-2'), NAMED);
});

test('without a reset time the wait still names the provider', (t) => {
  const w = world(t);
  w.hitOnA('pv-a', noResetTime);
  onB(w);
  w.drain(w.machineB);
  assert.equal(w.claim(w.machineA), null);
  const expected = { plain: "Waiting for Acme's usage limit to reset.", tech: 'provider limit (five_hour) · provider Acme' };
  for (const id of ['N-2', 'M-1']) assert.deepEqual(w.said(id), expected, id);
  const written = w.phases();
  assert.equal(w.claim(w.machineA), null);
  assert.equal(w.claim(w.machineB), null);
  assert.equal(w.phases(), written);
});

test('a Claude limit keeps the present sentence', (t) => {
  const w = world(t);
  w.hitOnA('pv-cl');
  w.task('p1', 'N-3', 'eng-first');
  assert.equal(w.claim(w.machineA), null);
  for (const id of ['N-2', 'N-3']) assert.deepEqual(w.said(id), PLAN, id);
});

test('the limit still holds the other machine after the one that hit it is removed', (t) => {
  const w = world(t);
  w.hitOnA('pv-a');
  for (const table of ['jobs', 'attempts']) w.s.db.prepare(`UPDATE ${table} SET machine_id=NULL WHERE machine_id=?`).run(w.machineA);
  w.s.db.prepare("UPDATE projects SET machine_id=NULL WHERE id='p1'").run();
  w.s.db.prepare('DELETE FROM machines WHERE id=?').run(w.machineA);
  onB(w);
  assert.deepEqual(w.drain(w.machineB), ['M-2', 'M-3']);
  assert.deepEqual(w.said('M-1'), NAMED);
});

test('the plain words name a provider, never a kind of provider', () => {
  assert.equal(words('waiting_limit', { provider: 'openai-compat', until: '14:00' }).plain, "Waiting for the AI plan's usage limit to reset at 14:00.");
  assert.equal(words('waiting_limit', { provider: 'Acme', until: '14:00' }).plain, "Waiting for Acme's usage limit to reset at 14:00.");
});
