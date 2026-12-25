// After three environment failures in a row a task stops and asks the owner. The engine counts the row, the pure state
// machine decides. The clock is fixed and moved past each rest, so what happens over time is exact.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { finishWork } from '../server/engine/report.ts';
import { ENV_FAILED_CAP, next } from '../shared/flow.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { ATTEMPT_FAILURE_CODES, WORD_CODES, isWordCode, words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { all, clock, joinMachine, one, seedProject } from './helpers/engine.ts';

const MIN = 60_000;
/** Longer than any rest: the 5 minutes after a failure of the machine and the 15 after a limit. */
const PAST_REST = 30 * MIN;
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] };
const PASS: JobResult = { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: '' } };
const ENV_BUILD: JobResult = { outcome: 'env_failed', files_changed: [], detail: 'The key was refused' };

/** The real app, with its engine on a fixed clock, one machine, and one ready task N-1 that may fail as often as it likes. */
function world(opts: Parameters<typeof seedProject>[2] = {}) {
  const s = setup(); const c = clock(); const ctx = s.app.engine;
  ctx.now = () => c.now;
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { engineersMax: 2, files: ['one'], ...opts });
  const claim = (): ClaimedJob | null => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  /** Moves past every rest and takes the next job, which must be of this kind. */
  const take = (kind: string) => { c.tick(PAST_REST); const job = claim(); assert.equal(job?.payload.kind, kind); return job!; };
  const stage = () => one<{ stage: string }>(s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage;
  const questions = () => all<any>(s.db, 'SELECT * FROM questions');

  /** One attempt that ends env_failed, reported by the build, the checks, the review, the merge, or as a job the runner could not do. */
  const envFailure = (by: 'build' | 'checks' | 'review' | 'merge' | 'job' = 'build') => {
    const build = take('build');
    if (by === 'build') return finish(build, ENV_BUILD);
    if (by === 'job') return finishWork(ctx, m.machine_id, build.id, { error: 'The machine ran out of space' });
    finish(build, BUILD_OK);
    // Tests, a review and a merge are run again up to the cap: the run after that ends the attempt.
    const upToTheCap = (first: ClaimedJob, kind: string, failed: JobResult) => {
      let ended = finish(first, failed);
      for (let i = 0; i < ENV_FAILED_CAP; i++) ended = finish(take(kind), failed);
      return ended;
    };
    const checks = claim()!;
    if (by === 'checks') return upToTheCap(checks, 'checks', { outcome: 'could_not_run', detail: 'The test runner would not start' });
    finish(checks, { outcome: 'passed' });
    const review = claim()!;
    if (by === 'review') return upToTheCap(review, 'review', { outcome: 'env_failed', detail: 'The reviewer could not be reached' });
    finish(review, PASS);
    return upToTheCap(claim()!, 'merge', { outcome: 'error', detail: 'The main line could not be updated' });
  };
  /** One attempt that ends as a counted failure (the checks fail). */
  const countedFailure = () => {
    finish(take('build'), BUILD_OK);
    finish(claim()!, { outcome: 'failed', failed: { cmd: 'npm test', exit: 1, output_tail: '' } });
  };
  /** One attempt that ends in a limit (not counted, and it holds the task for a while). */
  const limit = () => finish(take('build'), { outcome: 'limit', files_changed: [], limit: { window: 'five_hour', tech: 'the plan limit was reached' } });
  /** One attempt whose machine stopped answering. */
  const lost = () => { take('build'); c.tick(ctx.leaseMs + 1000); expireLeases(ctx); };
  const outcomes = () => all<any>(s.db, 'SELECT outcome, counted FROM attempts ORDER BY n').map((a) => `${a.outcome}${a.counted ? '+' : ''}`);
  return { s, c, ctx, m, claim, finish, take, stage, questions, envFailure, countedFailure, limit, lost, outcomes };
}

const attemptsCount = (w: ReturnType<typeof world>) => one<{ attempts_count: number }>(w.s.db, "SELECT attempts_count FROM tasks WHERE id='N-1'").attempts_count;

test('two environment failures leave the task ready; the third holds it with one question and nothing more is claimed', (t) => {
  const w = world(); t.after(w.s.close);
  w.envFailure(); w.envFailure();
  assert.equal(w.stage(), 'ready');
  assert.deepEqual(w.questions(), []);
  assert.equal(one<any>(w.s.db, 'SELECT phase FROM phases WHERE ended_at IS NULL').phase, 'waiting_start');
  assert.equal(attemptsCount(w), 0);

  w.envFailure();
  assert.equal(w.stage(), 'held');
  assert.equal(attemptsCount(w), 0, 'the attempts count does not change');
  assert.deepEqual(w.outcomes(), ['env_failed', 'env_failed', 'env_failed']);
  const [q, ...others] = w.questions();
  assert.equal(others.length, 0, 'one question');
  assert.equal(q.state, 'open'); assert.equal(q.task_id, 'N-1'); assert.equal(q.kind, 'question');
  assert.equal(q.body_code, 'question_env_cap');
  assert.deepEqual(JSON.parse(q.choices), [{ label: 'Try again', action: 'retry', primary: true }, { label: 'Drop this task', action: 'drop' }]);
  const held = one<any>(w.s.db, 'SELECT * FROM phases WHERE ended_at IS NULL');
  assert.equal(held.phase, 'held'); assert.ok(held.cause_tech && held.cause_plain);
  const asked = all<any>(w.s.db, "SELECT * FROM events WHERE kind='question'");
  assert.equal(asked.length, 1); assert.equal(asked[0].text_code, 'question_env_cap');

  for (let i = 0; i < 3; i++) { w.c.tick(24 * 60 * MIN); assert.equal(w.claim(), null, 'nothing is claimed while it waits for the owner'); }
  assert.equal(all(w.s.db, 'SELECT 1 FROM attempts').length, 3);
  assert.equal(w.questions().length, 1);
});

test('the machine reads the row: the failure that ends it is counted in, and the cap is 3', () => {
  const task = { id: 'N-1', stage: 'building' as const, attemptsCount: 0, solo: false };
  const attempt = { id: 'a', n: 3 };
  const policy = { projectStage: 'development' as const, maxAttempts: 3 };
  const event = { type: 'build_done' as const, result: ENV_BUILD };
  assert.equal(ENV_FAILED_CAP, 3);
  for (const before of [undefined, 0, 1]) {
    const t = next({ ...task, envFailedInRow: before }, attempt, event, policy)!;
    assert.equal(t.stage, 'ready', `after ${before ?? 'no'} earlier failures`); assert.equal(t.question, undefined);
  }
  const t = next({ ...task, envFailedInRow: 2 }, attempt, event, policy)!;
  assert.equal(t.stage, 'held'); assert.equal(t.phase?.phase, 'held'); assert.equal(t.task.attemptsCount, 0);
  assert.equal(t.attemptEnd?.counted, false); assert.equal(t.attemptEnd?.outcome, 'env_failed');
  assert.equal(t.question?.body.code, 'question_env_cap'); assert.equal(t.question?.body.params.n, 3);
  assert.deepEqual(t.question?.choices.map((c) => [c.label, c.action]), [['Try again', 'retry'], ['Drop this task', 'drop']]);
  assert.ok(t.events.some((e) => e.kind === 'question'));
  // Limits, lost leases and stops never ask, whatever the row is.
  const limited = next({ ...task, envFailedInRow: 5 }, attempt, { type: 'build_done', result: { outcome: 'limit', files_changed: [], limit: { window: 'week', tech: 'x' } } }, policy)!;
  assert.equal(limited.stage, 'ready'); assert.equal(limited.question, undefined);
  assert.equal(next({ ...task, envFailedInRow: 5 }, attempt, { type: 'lease_lost' }, policy)!.question, undefined);
});

test('a counted failure in between starts the row again', (t) => {
  const w = world({ maxAttempts: 9 }); t.after(w.s.close);
  w.envFailure(); w.envFailure();
  w.countedFailure();
  w.envFailure(); w.envFailure();
  assert.equal(w.stage(), 'ready', 'two in a row again, not four');
  assert.deepEqual(w.questions(), []);
  w.envFailure();
  assert.equal(w.stage(), 'held');
  assert.equal(attemptsCount(w), 1, 'only the counted one');
  assert.equal(w.questions().length, 1); assert.equal(w.questions()[0].body_code, 'question_env_cap');
  assert.deepEqual(w.outcomes(), ['env_failed', 'env_failed', 'checks_failed+', 'env_failed', 'env_failed', 'env_failed']);
});

test('a limit, a lost lease or a stop in between neither adds to the row nor resets it', (t) => {
  const w = world({ maxAttempts: 9 }); t.after(w.s.close);
  w.envFailure();
  w.limit();
  w.envFailure();
  assert.equal(w.stage(), 'ready', 'two failures, a limit does not make a third');
  w.lost();
  assert.equal(w.stage(), 'ready');
  w.limit();
  assert.deepEqual(w.questions(), []);
  w.envFailure();
  assert.equal(w.stage(), 'held', 'the third failure, with a limit and a lost lease between them');
  assert.equal(w.questions().length, 1);
  assert.equal(attemptsCount(w), 0);
  assert.deepEqual(w.outcomes(), ['env_failed', 'limit', 'env_failed', 'lost', 'limit', 'env_failed']);
});

test('a stop by the owner between failures does not reset the row', (t) => {
  const w = world({ maxAttempts: 9 }); t.after(w.s.close);
  w.envFailure(); w.envFailure();
  w.finish(w.take('build'), { outcome: 'aborted', files_changed: [] });
  assert.equal(w.stage(), 'ready');
  w.envFailure();
  assert.equal(w.stage(), 'held');
  assert.deepEqual(w.outcomes(), ['env_failed', 'env_failed', 'stopped', 'env_failed']);
});

test('after "Try again" it takes three new failures to stop again', async (t) => {
  const w = world(); t.after(w.s.close);
  await w.s.login();
  w.envFailure(); w.envFailure(); w.envFailure();
  assert.equal(w.stage(), 'held');
  const first = w.questions()[0];

  w.c.tick(MIN);
  const answered = await w.s.call('POST', `/api/questions/${first.id}/answer`, { choice: 'Try again' });
  assert.equal(answered.status, 200, JSON.stringify(answered.json));
  assert.equal(w.stage(), 'ready');

  w.envFailure(); w.envFailure();
  assert.equal(w.stage(), 'ready', 'two new failures leave it ready');
  assert.equal(w.questions().length, 1);
  w.envFailure();
  assert.equal(w.stage(), 'held', 'the third new one holds it again');
  const asked = w.questions();
  assert.equal(asked.length, 2); assert.deepEqual(asked.map((q) => q.state).sort(), ['answered', 'open']);
  assert.equal(asked.filter((q) => q.state === 'open')[0].body_code, 'question_env_cap');
  assert.equal(attemptsCount(w), 0);

  // "Drop this task" closes the new question the same way.
  const open = asked.find((q) => q.state === 'open')!;
  const dropped = await w.s.call('POST', `/api/questions/${open.id}/answer`, { choice: 'Drop this task' });
  assert.equal(dropped.status, 200, JSON.stringify(dropped.json));
  assert.equal(w.stage(), 'dropped');
});

test('a question about the task, whatever it was about, also starts the row again', (t) => {
  const w = world({ maxAttempts: 9 }); t.after(w.s.close);
  w.envFailure(); w.envFailure();
  // The engineer asks the owner something, and the owner dismisses it and sends the task back.
  w.finish(w.take('build'), { outcome: 'needs_you', files_changed: [], question: 'Which of the two should it be?' });
  assert.equal(w.stage(), 'held');
  w.s.db.prepare("UPDATE tasks SET stage='ready' WHERE id='N-1'").run();
  w.envFailure(); w.envFailure();
  assert.equal(w.stage(), 'ready', 'two failures after the question');
  w.envFailure();
  assert.equal(w.stage(), 'held');
  assert.deepEqual(w.questions().map((q) => q.body_code), ['question_engineer_asks', 'question_env_cap']);
});

for (const by of ['build', 'checks', 'review', 'merge', 'job'] as const) {
  test(`a failing ${by === 'job' ? 'job the runner could not do' : `${by} step`} counts towards the row`, (t) => {
    const w = world(); t.after(w.s.close);
    w.envFailure(by); w.envFailure(by);
    assert.equal(w.stage(), 'ready');
    w.envFailure(by);
    assert.equal(w.stage(), 'held');
    assert.equal(w.questions().length, 1);
    assert.equal(attemptsCount(w), 0);
    assert.deepEqual(w.outcomes(), ['env_failed', 'env_failed', 'env_failed']);
  });
}

test('the steps count together: a build, a merge and a job failing in a row hold the task', (t) => {
  const w = world(); t.after(w.s.close);
  w.envFailure('build'); w.envFailure('merge');
  assert.equal(w.stage(), 'ready');
  w.envFailure('job');
  assert.equal(w.stage(), 'held');
  assert.equal(w.questions()[0].body_code, 'question_env_cap');
});

test('the new question has a code, a technical wording and a plain one, in the words and as stored', (t) => {
  assert.ok(isWordCode('question_env_cap')); assert.ok(WORD_CODES.includes('question_env_cap'));
  const w = words('question_env_cap', { n: 3, last: 'The key was refused' });
  assert.equal(w.code, 'question_env_cap');
  assert.match(w.tech, /3/); assert.match(w.tech, /The key was refused/);
  assert.match(w.plain, /something on the computer went wrong several times in a row/i);
  assert.match(w.plain, /stopped/); assert.match(w.plain, /money/); assert.match(w.plain, /try again/i); assert.match(w.plain, /drop the task/i);
  assert.notEqual(w.tech, w.plain);
  const bare = words('question_env_cap', {});
  assert.ok(bare.tech && bare.plain);
  assert.doesNotMatch(bare.tech, /undefined|null/);
  // Without ids, paths, commands, provider names or jargon.
  const clean = /\b[A-Z]{1,3}-\d+\b|[0-9a-f]{8}-|[/\\~]|npm|git\b|claude|anthropic|codex|gemini|openai|opencode|undefined|null|oracle|gate|lane|runner/i;
  assert.doesNotMatch(w.plain, clean); assert.doesNotMatch(bare.plain, clean);
  assert.equal(isWordCode('env_failed'), true);
  assert.ok(ATTEMPT_FAILURE_CODES.includes('env_failed'));

  const s = world(); t.after(s.s.close);
  s.envFailure(); s.envFailure(); s.envFailure();
  const q = s.questions()[0];
  assert.equal(q.body_code, 'question_env_cap');
  assert.match(q.body_tech, /3/); assert.match(q.body_tech, /The key was refused/);
  assert.ok(q.body_plain); assert.doesNotMatch(q.body_plain, clean);
  assert.equal(q.body_plain_by, 'template');
  const event = all<any>(s.s.db, "SELECT * FROM events WHERE kind='question'")[0];
  assert.ok(event.text_code && event.text_tech && event.text_plain); assert.doesNotMatch(event.text_plain, clean);
  const phase = one<any>(s.s.db, 'SELECT * FROM phases WHERE ended_at IS NULL');
  assert.ok(phase.cause_code && phase.cause_tech && phase.cause_plain);
  const attempt = one<any>(s.s.db, 'SELECT * FROM attempts ORDER BY n DESC LIMIT 1');
  assert.equal(attempt.fail_code, 'env_failed'); assert.ok(attempt.fail_tech && attempt.fail_plain);
});
