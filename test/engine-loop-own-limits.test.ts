// A task is judged by the try limit and the stuck limits of the loop that built its newest attempt: Build (id p1) and a
// maintenance loop 'm' in one project. An attempt with no loop, and a task with no attempt, belong to Build.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { buildLeadPrompt } from '../server/engine/roles/lead-prompt.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import { words } from '../shared/words.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const HOUR = 3_600_000;
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] };
const TESTS_RED: JobResult = { outcome: 'failed', failed: { cmd: 'test -f built.txt', exit: 1, output_tail: 'no' } };

type Limits = { tries?: number; failures?: number | null; hours?: number | null };

async function world(t: TestContext, o: { build?: Limits; maintain?: Limits } = {}) {
  const c = clock(T0);
  const s = setup({ app: { now: () => c.now } });
  t.after(s.close);
  await s.login();
  const ctx = makeCtx(s.db, c);
  const machine = joinMachine(s.db).machine_id;
  s.db.prepare('UPDATE machines SET engineer_slots=10, test_slots=5').run();
  seedProject(s.db, machine, { engineersMax: 5 });
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  s.db.exec("UPDATE projects SET setup_state='ready'");
  s.db.prepare("INSERT INTO loops (id, project_id, name, job, sort, state, engineers_max) VALUES ('m','p1','Look after','maintain',1,'running',5)").run();
  for (const [id, l] of [['p1', o.build ?? {}], ['m', o.maintain ?? {}]] as const)
    s.db.prepare('UPDATE loops SET max_attempts=?, stuck_failures=?, stuck_hours=? WHERE id=?').run(l.tries ?? 3, l.failures ?? null, l.hours ?? null, id);

  let seq = 0;
  const task = (kind: string, stage?: string) => { seq++; addTask(s.db, `N-${seq}`, seq, { kind, stage, files: [`f${seq}.ts`] }); return `N-${seq}`; };
  const claim = () => claimWork(ctx, machine, { free_engineer_slots: 1, free_test_slots: 1 });
  const drain = () => {
    const jobs: ClaimedJob[] = [];
    for (let job = claim(); job; job = claim()) { jobs.push(job); c.tick(); assert.ok(jobs.length <= 20, 'claims end'); }
    return jobs;
  };
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, machine, job.id, { result });
  /** Builds each task handed out and lets its tests fail once; `between` runs after the hand-out. */
  const failOnce = (between = () => {}) => {
    const builds = drain();
    between();
    for (const job of builds) finish(job, BUILD_OK);
    for (const job of drain().filter((j) => j.payload.kind === 'checks')) finish(job, TESTS_RED);
  };
  const builtBy = (id: string) => all<{ loop_id: string | null }>(s.db, 'SELECT loop_id FROM attempts WHERE task_id=? ORDER BY n', id).map((a) => a.loop_id);
  const stage = (id: string) => one<{ stage: string }>(s.db, 'SELECT stage FROM tasks WHERE id=?', id).stage;
  /** An attempt that is over, or still open when `outcome` is null. */
  const attempt = (id: string, n: number, loop: string | null, outcome: string | null = 'checks_failed') =>
    s.db.prepare('INSERT INTO attempts (id, task_id, n, started_at, ended_at, outcome, counted, fail_code, loop_id) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(`${id}-a${n}`, id, n, T0 + n, outcome ? T0 + n + 1 : null, outcome, outcome ? 1 : 0, outcome, loop);
  const since = (id: string, ms: number) => s.db.prepare('UPDATE tasks SET stage_since=? WHERE id=?').run(c.now - ms, id);
  /** What Now's card, the task's detail and the lead's prompt say about one task; they must agree. */
  const stuck = async (id: string) => {
    const card = ((await s.call('GET', '/api/now?since=0')).json as NowAnswer).cards.find((x) => x.id === id)!;
    const detail = (await s.call('GET', `/api/tasks/${id}`)).json as TaskDetail;
    const text = buildLeadPrompt(s.db, 'p1', c.now)!;
    const line = (JSON.parse(text.slice(text.indexOf('[\n'))) as { id: string; stuck: ({ code: 'stuck_same_failure' | 'stuck_long_stage' } & Record<string, string | number>) | null }[]).find((x) => x.id === id)!;
    assert.deepEqual(detail.stuck, card.stuck, `${id}: card and detail`);
    if (!line.stuck) { assert.equal(card.stuck, undefined, `${id}: the lead says not stuck`); return null; }
    const { code, ...params } = line.stuck;
    const w = words(code, params);
    assert.deepEqual(card.stuck, { tech: w.tech, plain: w.plain }, `${id}: the lead and the card`);
    return code;
  };
  return { ...s, c, task, failOnce, builtBy, stage, attempt, since, stuck };
}

for (const [name, build, maintain, fixStage, featureStage] of [
  ['(1) Build allows 5 tries and maintenance 1: the fix is put on hold, the feature is ready again', 5, 1, 'held', 'ready'],
  ['(2) Build allows 1 try and maintenance 5: the fix is ready again, the feature is put on hold', 1, 5, 'ready', 'held'],
] as const) {
  test(name, async (t) => {
    const w = await world(t, { build: { tries: build }, maintain: { tries: maintain } });
    const feature = w.task('feature');
    const fix = w.task('fix');
    w.failOnce();
    assert.deepEqual([w.builtBy(fix), w.builtBy(feature)], [['m'], ['p1']]);
    assert.deepEqual([w.stage(fix), w.stage(feature)], [fixStage, featureStage]);
  });
}

test('(3) two failures of one kind: not stuck under a maintenance limit of three, stuck under Build with none stored', async (t) => {
  const w = await world(t, { maintain: { failures: 3 } });
  const fix = w.task('fix');
  const feature = w.task('feature');
  for (const n of [1, 2]) { w.attempt(fix, n, 'm'); w.attempt(feature, n, 'p1'); }
  assert.equal(await w.stuck(fix), null);
  assert.equal(await w.stuck(feature), 'stuck_same_failure');
});

test('(4) one hour on maintenance: a fix two hours in review is stuck, a feature is not', async (t) => {
  const w = await world(t, { maintain: { hours: 1 } });
  const fix = w.task('fix', 'review');
  const feature = w.task('feature', 'review');
  w.attempt(fix, 1, 'm', null); w.attempt(feature, 1, 'p1', null);
  w.since(fix, 2 * HOUR); w.since(feature, 2 * HOUR);
  assert.equal(await w.stuck(fix), 'stuck_long_stage');
  assert.equal(await w.stuck(feature), null);
});

test('(5) an attempt with no loop, and a task with no attempt, follow the Build loop', async (t) => {
  const w = await world(t, { build: { failures: 3, hours: 1 } });
  const old = w.task('fix');
  for (const n of [1, 2]) w.attempt(old, n, null);
  const untouched = w.task('fix', 'review');
  w.since(untouched, 2 * HOUR);
  assert.equal(await w.stuck(old), null);
  assert.equal(await w.stuck(untouched), 'stuck_long_stage');
});

test('(5) a failed try with no loop counts against the Build loop\'s try limit', async (t) => {
  const w = await world(t, { build: { tries: 1 }, maintain: { tries: 5 } });
  const feature = w.task('feature');
  w.failOnce();
  assert.equal(w.stage(feature), 'held');

  const old = await world(t, { build: { tries: 5 }, maintain: { tries: 1 } });
  const fix = old.task('fix');
  // Handed out by the maintenance loop, then the attempt loses its loop, as attempts from before attempts had one.
  old.failOnce(() => old.db.prepare('UPDATE attempts SET loop_id=NULL').run());
  assert.deepEqual([old.builtBy(fix), old.stage(fix)], [[null], 'ready']);
});

test('(6) a fix built by maintenance and then by Build is judged by the Build loop\'s limits', async (t) => {
  const w = await world(t, { build: { tries: 5 }, maintain: { tries: 2, failures: 3 } });
  const fix = w.task('fix');
  w.failOnce();
  assert.deepEqual([w.builtBy(fix), w.stage(fix)], [['m'], 'ready']);
  w.db.prepare("UPDATE loops SET state='stopped' WHERE id='m'").run();
  w.failOnce();
  assert.deepEqual(w.builtBy(fix), ['m', 'p1']);
  assert.equal(w.stage(fix), 'ready', 'two tries are under Build\'s five, though maintenance allows two');
  assert.equal(await w.stuck(fix), 'stuck_same_failure', 'Build stores no number, so two failures of one kind are stuck');
});

test('(7) a value out of range on the maintenance loop gives the default, not the Build loop\'s number', async (t) => {
  const w = await world(t, { build: { failures: 5, hours: 48 }, maintain: { failures: 99, hours: 0 } });
  const fix = w.task('fix');
  for (const n of [1, 2]) w.attempt(fix, n, 'm');
  assert.equal(await w.stuck(fix), 'stuck_same_failure');
  const long = w.task('fix', 'review');
  w.attempt(long, 1, 'm', null);
  w.since(long, 5 * HOUR);
  assert.equal(await w.stuck(long), 'stuck_long_stage');
});
