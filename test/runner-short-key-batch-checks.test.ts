// A local AI server takes any word as its key, also one that stands in a test command. The commands of a full test run
// and what each was expected to show are the server's own, sent with the job: the server makes the repair task and the
// search for the breaking change from them, so they arrive as they are. So does the command a task's test run failed on,
// which the server compares with those of the main line, and so do the two limit windows a connected AI server gives.
// Every other text still hides the key. Every value here is made up. No model and no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyBatchResult, startBatch } from '../server/engine/batch.ts';
import { takeBisect } from '../server/engine/bisect-job.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { Outbox } from '../server/engine/context.ts';
import { hideEvents, hideResult } from '../runner/hide-report.ts';
import { parseResult } from '../shared/runner-api.ts';
import type { BatchResult, BisectPayload, ClaimedJob, JobPayload, JobResult, RunnerEvent } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const KEYS = ['cont', 'good', 'test', 'exit0'];
const CHECKS = [{ cmd: 'npm test', expect: 'exit0' }, { cmd: 'echo hello', expect: 'contains:all good' }];
const red = (detail: string): BatchResult => ({ outcome: 'red', detail, failures: CHECKS.map((c) => ({ ...c, exit: 1 })) });

/** The batch result as it reaches the server: hidden by the runner, then read by the server. */
function arrived(key: string) {
  const parsed = parseResult('batch', hideResult('batch', red(`the key is ${key}`), [key]));
  assert.ok(parsed.ok, key);
  return parsed.value as BatchResult;
}

test('a red run of all tests arrives with its commands and expectations unchanged', () => {
  for (const key of KEYS) assert.deepEqual(arrived(key).failures, red('').failures, key);
});

/** A project on a running loop with a run of all tests going, which the arrived result for `key` then ends. */
function ended(stage: 'development' | 'maintained', key: string) {
  const s = setup();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { loop: true, projectStage: stage });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  const batch = startBatch(s.db, 'p1', 'a'.repeat(40), T0)!;
  const result = arrived(key);
  const applied = applyBatchResult(s.db, batch, { result: 'red', failures: result.failures! }, T0 + 1000);
  return { s, machine: m.machine_id, applied };
}

test('the repair task of a project in development checks exactly what failed', (t) => {
  for (const key of KEYS) {
    const w = ended('development', key); t.after(w.s.close);
    assert.ok(w.applied.repairTaskId, key);
    const task = one<{ checks: string }>(w.s.db, 'SELECT checks FROM tasks WHERE id=?', w.applied.repairTaskId!);
    assert.deepEqual(JSON.parse(task.checks), CHECKS, key);
  }
});

test('the search for the breaking change in a Maintained project runs exactly what failed', (t) => {
  for (const key of KEYS) {
    const w = ended('maintained', key); t.after(w.s.close);
    const job = takeBisect(makeCtx(w.s.db, clock(T0 + 2000)), new Outbox(), { id: w.machine });
    assert.ok(job, key);
    assert.deepEqual((JSON.parse(job.payload) as BisectPayload).checks, CHECKS, key);
  }
});

test('the same keys stay hidden in details, in other reports and in events', () => {
  for (const key of KEYS) {
    const said = `the key is ${key}`, gone = 'the key is ***';
    assert.equal(arrived(key).detail, gone, key);
    const checks = (cmd: string, t: string): JobResult => ({ outcome: 'failed', detail: t, failed: { cmd, exit: 1, output_tail: t }, blocks: [{ rule: 'uncommitted', tech: t }] });
    assert.deepEqual(hideResult('checks', checks(said, said), [key]), checks(said, gone), key);
    const bisect = (t: string): JobResult => ({ outcome: 'done', culprit: null, revert_sha: null, suspects: [], outcomes: [], failed: { cmd: t, exit: 1, output_tail: t } });
    assert.deepEqual(hideResult('bisect', bisect(said), [key]), bisect(gone), key);
    const events = (cmd: string): RunnerEvent[] => [{ id: '00000000-0000-4000-8000-000000000001', kind: 'check_run',
      data: { layer: 'full', cmd, tree_sha: 'a'.repeat(40), exit: 1, ok: false, cached: false, flaky: false, queued_ms: null, duration_ms: 1 } }];
    assert.deepEqual(hideEvents(events(said), [key]), events(gone), key);
  }
});

test("a task's test run that fails as the main line does is not counted", (t) => {
  const s = setup(); t.after(s.close);
  const c = clock(), ctx = s.app.engine;
  ctx.now = () => c.now;
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { checks: [CHECKS[0]!], files: ['one'] });
  const claim = () => { c.tick(); return claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!; };
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result: hideResult(job.payload.kind, result, ['test']) });
  const build = claim();
  // The main line turns red while the task is being built.
  const batch = startBatch(s.db, 'p1', 'a'.repeat(40), c.tick())!;
  applyBatchResult(s.db, batch, { result: 'red', failures: arrived('test').failures! }, c.tick());
  finish(build, { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['one'] });
  const checks = claim();
  assert.equal(checks.payload.kind, 'checks');
  finish(checks, { outcome: 'failed', failed: { cmd: 'npm test', exit: 1, output_tail: 'not ok' } });
  assert.deepEqual({ ...one<object>(s.db, "SELECT outcome, counted FROM attempts WHERE task_id='N-1'") }, { outcome: 'requeued_red', counted: 0 });
});

const LIMITED: [JobPayload['kind'], (window: string, tech: string) => JobResult][] = [
  ['build', (window, tech) => ({ outcome: 'limit', files_changed: [], limit: { window, tech } })],
  ['review', (window, tech) => ({ outcome: 'limit', limit: { window, tech } })],
  ['role', (window, tech) => ({ outcome: 'limit', limit: { window, tech } })],
];

test("the limit windows of a connected AI server stay, while the limit's text is hidden", () => {
  for (const window of ['rate', 'quota']) {
    for (const [kind, limited] of LIMITED) {
      const hidden = hideResult(kind, limited(window, `the key is ${window}`), [window]);
      assert.deepEqual(hidden, limited(window, 'the key is ***'), `${kind}, ${window}`);
      assert.equal(parseResult(kind, hidden).ok, true, `${kind}, ${window}`);
    }
  }
});

const run = (window: string): RunnerEvent[] => [{ id: '00000000-0000-4000-8000-000000000002', kind: 'model_run', data: {
  role: 'build', provider_kind: 'x', model_id: 'x', effort: 'x', started_at: 1, ended_at: 2, cost_usd: null, cost_estimated: false,
  tokens_in: 1, tokens_out: 2, tokens_cache: null, state: 'limit', limits: [{ window: window as 'week', used_pct: 1 }],
} }];

test('any other window is hidden, and so are those two in a model run', () => {
  for (const [kind, limited] of LIMITED) {
    assert.deepEqual(hideResult(kind, limited('monthly', 'x'), ['month']), limited('***ly', 'x'), kind);
  }
  for (const window of ['rate', 'quota']) assert.deepEqual(hideEvents(run(window), [window]), run('***'), window);
});

test('nothing is written into the given objects', () => {
  for (const key of KEYS) {
    const given = red(`the key is ${key}`);
    const hidden = hideResult('batch', given, [key]) as BatchResult;
    assert.deepEqual(given, red(`the key is ${key}`), key);
    assert.notEqual(hidden.failures![0], given.failures![0]);
  }
  for (const [kind, limited] of LIMITED) {
    const given = limited('rate', 'the key is rate');
    hideResult(kind, given, ['rate']);
    assert.deepEqual(given, limited('rate', 'the key is rate'), kind);
  }
  const events = run('rate');
  hideEvents(events, ['rate']);
  assert.deepEqual(events, run('rate'));
});
