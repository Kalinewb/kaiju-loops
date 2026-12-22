import type { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { providerHolds } from '../server/engine/hold.ts';
import { getJob } from '../server/engine/jobs.ts';
import { finishWork } from '../server/engine/report.ts';
import type { BuildPayload, ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { WAIT_CODES } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const heldUntil = (db: DatabaseSync, machineId: string, kind: string | null, now: number) => providerHolds(db, machineId, now).find((h) => h.provider === kind)?.until;

const MIN = 60_000;
const RESET = T0 + 90 * MIN; // 11:30
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] };
const PASS: JobResult = { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: '' } };
const limit = (resets_at?: number, window = 'five_hour'): JobResult => ({ outcome: 'limit', files_changed: [], limit: { window, tech: 'claude-code said: limit', ...(resets_at === undefined ? {} : { resets_at }) } });

/** A running loop with one ready task, N-1, on the machine's default provider. */
function world(opts: Parameters<typeof seedProject>[2] = {}) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, m.machine_id, { engineersMax: 5, files: ['one'], ...opts });
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  /** Gives the task to a person who works with this provider. */
  const assign = (taskId: string, kind: string) => {
    s.db.prepare('INSERT OR IGNORE INTO providers (id, kind, name, created_at) VALUES (?,?,?,?)').run(`v-${kind}`, kind, kind, T0);
    s.db.prepare("INSERT OR IGNORE INTO people (id, project_id, template, name, provider_id) VALUES (?,'p1','engineer','Engineer',?)").run(`e-${kind}`, `v-${kind}`);
    s.db.prepare('UPDATE tasks SET assignee_person_id=? WHERE id=?').run(`e-${kind}`, taskId);
  };
  const wait = (taskId: string) => one<any>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', taskId);
  return { s, c, ctx, m, claim, finish, assign, wait };
}
type World = ReturnType<typeof world>;

const taskOf = (job: ClaimedJob | null) => job?.payload.task.id;
const kindOf = (job: ClaimedJob | null) => job?.payload.kind;

/** Every wait written so far has a code and both wordings, and the plain one is free of ids and provider names. */
function assertWaits(w: World) {
  const waits = all<any>(w.s.db, "SELECT * FROM phases WHERE phase LIKE 'waiting%'");
  assert.ok(waits.length > 0);
  for (const p of waits) {
    assert.ok(WAIT_CODES.includes(p.cause_code), `${p.phase}: ${p.cause_code}`);
    assert.ok(p.cause_tech && p.cause_plain, `${p.phase} has both wordings`);
    assert.notEqual(p.cause_tech, p.cause_plain);
    assert.doesNotMatch(p.cause_plain, /\b[A-Z]{1,3}-\d+\b|[0-9a-f]{8}-|claude|anthropic|codex|gemini|openai|opencode|five_hour|undefined|null/i);
  }
}

test('a task stopped by a limit is not claimed one millisecond before the reset time, and is claimed at it', (t) => {
  const w = world(); t.after(w.s.close);
  w.finish(w.claim()!, limit(RESET));
  w.c.now = RESET - 1;
  assert.equal(w.claim(), null);
  assert.equal(w.wait('N-1').phase, 'waiting_limit');
  assert.equal(w.wait('N-1').cause_plain, "Waiting for the AI plan's usage limit to reset at 11:30.");
  assert.equal(all(w.s.db, "SELECT 1 FROM phases WHERE phase='waiting_limit'").length, 1, 'asking again does not write the same wait again');
  w.c.now = RESET;
  const again = w.claim()!;
  assert.equal((again.payload as BuildPayload).attempt.n, 2);
  assert.equal(w.wait('N-1').phase, 'building');
  assert.equal(one<any>(w.s.db, "SELECT attempts_count FROM tasks WHERE id='N-1'").attempts_count, 0);
  assertWaits(w);
});

for (const [name, resets] of [['no reset time', undefined], ['a reset time already in the past', T0 - MIN]] as const) {
  test(`a limit with ${name} holds the task for 15 minutes after the attempt ended`, (t) => {
    const w = world(); t.after(w.s.close);
    const build = w.claim()!;
    const ended = w.c.tick(MIN);
    w.finish(build, limit(resets));
    w.c.now = ended + 15 * MIN - 1;
    assert.equal(w.claim(), null);
    assert.equal(w.wait('N-1').cause_plain, "Waiting for the AI plan's usage limit to reset.", 'no time is claimed that nobody gave');
    w.c.now = ended + 15 * MIN;
    assert.equal(kindOf(w.claim()), 'build');
    assertWaits(w);
  });
}

test('a second task on the same provider waits too, while one on another provider starts', (t) => {
  const w = world(); t.after(w.s.close);
  w.assign('N-1', 'claude-code');
  const first = w.claim()!;
  addTask(w.s.db, 'N-2', 2, { files: ['two'], priority: 'critical' }); w.assign('N-2', 'claude-code');
  addTask(w.s.db, 'N-3', 3, { files: ['three'] }); w.assign('N-3', 'openai-compat');
  addTask(w.s.db, 'N-4', 4, { files: ['four'], priority: 'low' }); w.assign('N-4', 'openai-compat'); // a person on the other provider, so the default rules do not give it to the held first engineer
  w.finish(first, limit(RESET));
  assert.equal(taskOf(w.claim()), 'N-3');
  assert.equal(taskOf(w.claim()), 'N-4');
  assert.equal(w.claim(), null);
  for (const id of ['N-1', 'N-2']) assert.equal(w.wait(id).phase, 'waiting_limit', id);
  assertWaits(w);
  w.c.now = RESET;
  assert.equal(taskOf(w.claim()), 'N-2');
  assert.equal(w.wait('N-1').cause_code, 'waiting_start', 'the limit is over, so it now waits for its turn');
  assert.equal(taskOf(w.claim()), 'N-1');
});

test('tasks without a provider of their own share the machine\'s default one', (t) => {
  const w = world(); t.after(w.s.close);
  const first = w.claim()!;
  addTask(w.s.db, 'N-2', 2, { files: ['two'] });
  w.finish(first, limit(RESET));
  w.c.now = RESET - 1;
  assert.equal(w.claim(), null);
  assert.equal(w.wait('N-2').phase, 'waiting_limit');
});

test('the longest of two limits counts, and providerHolds answers per provider and machine', (t) => {
  const w = world(); t.after(w.s.close);
  addTask(w.s.db, 'N-2', 2, { files: ['two'] });
  const a = w.claim()!, b = w.claim()!;
  assert.equal(heldUntil(w.s.db, w.m.machine_id, null, w.c.now), undefined);
  w.finish(a, limit(RESET + MIN, 'week')); w.finish(b, limit(RESET));
  const other = joinMachine(w.s.db, 'Other');
  assert.equal(heldUntil(w.s.db, w.m.machine_id, null, w.c.now), RESET + MIN);
  assert.equal(heldUntil(w.s.db, w.m.machine_id, 'claude-code', w.c.now), undefined);
  assert.equal(heldUntil(w.s.db, other.machine_id, null, w.c.now), undefined);
  assert.equal(heldUntil(w.s.db, w.m.machine_id, null, RESET + MIN), undefined, 'free at the reset time itself');
});

test('queued reviews stay queued until the reset and are then handed out; test runs and merges go on', (t) => {
  const w = world(); t.after(w.s.close);
  for (const [id, n] of [['N-2', 2], ['N-3', 3], ['N-4', 4]] as const) addTask(w.s.db, id, n, { files: [id] });
  const builds = [w.claim()!, w.claim()!, w.claim()!, w.claim()!];
  // N-1 gets as far as a queued merge, N-2 and N-3 as far as a queued review, and N-4 hits the limit.
  const byId = (id: string) => builds.find((j) => taskOf(j) === id)!;
  w.finish(byId('N-1'), BUILD_OK); w.finish(w.claim()!, { outcome: 'passed' }); w.finish(w.claim()!, PASS);
  const merge = w.claim()!;
  w.c.tick(); w.finish(byId('N-2'), BUILD_OK); const checks2 = w.claim()!;
  w.c.tick(); w.finish(byId('N-3'), BUILD_OK);
  w.finish(byId('N-4'), limit(RESET));
  w.finish(checks2, { outcome: 'passed' });
  const checks3 = w.claim()!;
  assert.equal(kindOf(checks3), 'checks', 'a test run is not held');
  w.c.tick(); w.finish(checks3, { outcome: 'passed' });
  w.s.db.prepare("UPDATE jobs SET state='queued', lease_until=NULL WHERE id=?").run(merge.id);
  assert.equal(kindOf(w.claim()), 'merge', 'a merge is not held');

  w.c.now = RESET - 1;
  assert.equal(w.claim(), null);
  const reviews = all<any>(w.s.db, "SELECT * FROM jobs WHERE kind='review' AND task_id IN ('N-2','N-3') ORDER BY task_id");
  assert.deepEqual(reviews.map((j) => j.state), ['queued', 'queued']);
  for (const j of reviews) {
    assert.equal(w.wait(j.task_id).phase, 'waiting_limit'); assert.equal(w.wait(j.task_id).attempt_id, j.attempt_id);
    assert.equal(one<any>(w.s.db, 'SELECT stage FROM tasks WHERE id=?', j.task_id).stage, 'review');
  }
  assertWaits(w);

  w.c.now = RESET;
  const first = w.claim()!;
  assert.equal(first.id, reviews[0].id); assert.equal(getJob(w.s.db, first.id)!.state, 'leased'); assert.equal(first.lease_until, RESET + w.ctx.leaseMs);
  assert.equal(w.wait('N-2').phase, 'review');
  assert.equal(w.wait('N-3').phase, 'waiting_review', 'the limit is over, so it now waits for the reviewer');
  assert.equal(w.claim()!.id, reviews[1].id);
  assert.equal(w.wait('N-3').phase, 'review');
  w.finish(first, PASS);
  assert.equal(one<any>(w.s.db, "SELECT stage FROM tasks WHERE id='N-2'").stage, 'merging');
  assertWaits(w);
});

test('a limit hit by a review holds its task as well', (t) => {
  const w = world(); t.after(w.s.close);
  w.finish(w.claim()!, BUILD_OK); w.finish(w.claim()!, { outcome: 'passed' });
  w.finish(w.claim()!, { outcome: 'limit', limit: { window: 'week', tech: 'limit', resets_at: RESET } });
  w.c.now = RESET - 1; assert.equal(w.claim(), null);
  w.c.now = RESET; assert.equal(kindOf(w.claim()), 'build');
});

test('after a failure of the machine the task rests 5 minutes, and only that task', (t) => {
  const w = world(); t.after(w.s.close);
  const build = w.claim()!;
  addTask(w.s.db, 'N-2', 2, { files: ['two'] });
  finishWork(w.ctx, w.m.machine_id, build.id, { error: 'not logged in' });
  assert.equal(taskOf(w.claim()), 'N-2');
  w.c.now = T0 + 5 * MIN - 1;
  assert.equal(w.claim(), null);
  const wait = w.wait('N-1');
  assert.equal(wait.phase, 'waiting_start'); assert.equal(wait.cause_code, 'waiting_retry');
  assert.equal(wait.cause_tech, 'retry after an environment failure, not before 10:05');
  assert.equal(wait.cause_plain, 'Something on the computer went wrong, so this waits a few minutes before the next try at 10:05.');
  w.c.now = T0 + 5 * MIN;
  assert.equal(taskOf(w.claim()), 'N-1');
  assertWaits(w);
});

test('a held task keeps its cause when every engineer is busy or it depends on another task', (t) => {
  const w = world({ engineersMax: 2 }); t.after(w.s.close);
  addTask(w.s.db, 'N-2', 2, { files: ['two'] });
  const a = w.claim()!, b = w.claim()!;
  w.finish(a, limit(RESET));
  finishWork(w.ctx, w.m.machine_id, b.id, { error: 'no space' });
  w.s.db.prepare("INSERT INTO task_deps (task_id, dep_id) VALUES ('N-1','N-2'), ('N-2','N-1')").run();
  w.assign('N-2', 'codex-cli');
  const shown = () => ['N-1', 'N-2'].map((id) => w.wait(id).cause_code);
  assert.equal(w.claim(), null);
  assert.deepEqual(shown(), ['waiting_limit', 'waiting_retry'], 'not waiting_deps');
  w.s.db.prepare('UPDATE loops SET engineers_max=1').run();
  addTask(w.s.db, 'N-3', 3, { files: ['three'] }); w.assign('N-3', 'codex-cli');
  addTask(w.s.db, 'N-5', 5, { files: ['five'] }); w.assign('N-5', 'codex-cli');
  assert.equal(taskOf(w.claim()), 'N-3');
  assert.equal(w.claim(), null);
  assert.equal(w.wait('N-5').cause_code, 'waiting_slot');
  assert.deepEqual(shown(), ['waiting_limit', 'waiting_retry'], 'not waiting_slot');
  assertWaits(w);
});
