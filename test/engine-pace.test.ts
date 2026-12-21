import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork, storeEvents } from '../server/engine/report.ts';
import type { BuildPayload, ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { WAIT_CODES } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

// The server's own time zone decides how a time is written, so the test fixes it.
process.env.TZ = 'UTC';

/** The validator's problem text travels in the technical wording; the plain one is a fixed sentence. */
const techMatches = (re: RegExp) => (e: unknown) => re.test(String((e as { extra?: { tech?: string } }).extra?.tech)) && String((e as Error).message).endsWith('Nothing was stored.');
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
// T0 is Sunday 10:00. The provider's week runs from 3.5 days before to 3.5 days after it, so half of it has passed.
const STARTS = T0 - 3.5 * DAY;
const RESETS = T0 + 3.5 * DAY; // Wednesday 22:00
// A steady loop with a share of 50 may have used 25 by T0. At 30 it may start again when the line reaches 30:
// 30 / 50 of the week after STARTS, which is Monday 02:48.
const NEXT = STARTS + 0.6 * 7 * DAY;
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] };
const PASS: JobResult = { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: '' } };

function world(opts: { goal?: 'fast' | 'steady'; share?: number; engineersMax?: number } = {}) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, m.machine_id, { engineersMax: opts.engineersMax ?? 5, files: ['one'] });
  s.db.prepare('UPDATE loops SET goal=?, week_share=?').run(opts.goal ?? 'steady', opts.share ?? 50);
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  const assign = (taskId: string, kind: string) => {
    s.db.prepare('INSERT OR IGNORE INTO providers (id, kind, name, created_at) VALUES (?,?,?,?)').run(`v-${kind}`, kind, kind, T0);
    s.db.prepare("INSERT OR IGNORE INTO people (id, project_id, template, name, provider_id) VALUES (?,'p1','engineer','Engineer',?)").run(`e-${kind}`, `v-${kind}`);
    s.db.prepare('UPDATE tasks SET assignee_person_id=? WHERE id=?').run(`e-${kind}`, taskId);
  };
  const sample = (kind: string, used: number, resets: number | null = RESETS, at = T0, window = 'week') => {
    s.db.prepare('INSERT OR IGNORE INTO providers (id, kind, name, created_at) VALUES (?,?,?,?)').run(`v-${kind}`, kind, kind, T0);
    s.db.prepare('INSERT INTO limit_samples (provider_id, "window", used_pct, resets_at, at) VALUES (?,?,?,?,?)').run(`v-${kind}`, window, used, resets, at);
  };
  const wait = (taskId: string) => one<any>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', taskId);
  /** Takes N-1 to a queued review. */
  const toReview = () => { w.finish(w.claim()!, BUILD_OK); w.finish(w.claim()!, { outcome: 'passed' }); };
  const w = { s, c, ctx, m, claim, finish, assign, sample, wait, toReview };
  return w;
}
type World = ReturnType<typeof world>;
const kindOf = (job: ClaimedJob | null) => job?.payload.kind;
const taskOf = (job: ClaimedJob | null) => job?.payload.task.id;

/** Every wait has a code and both wordings, and the plain one names no id or provider. */
function assertWaits(w: World) {
  const waits = all<any>(w.s.db, "SELECT * FROM phases WHERE phase LIKE 'waiting%'");
  assert.ok(waits.length > 0);
  for (const p of waits) {
    assert.ok(WAIT_CODES.includes(p.cause_code), `${p.phase}: ${p.cause_code}`);
    assert.ok(p.cause_tech && p.cause_plain, `${p.phase} has both wordings`);
    assert.notEqual(p.cause_tech, p.cause_plain);
    assert.doesNotMatch(p.cause_plain, /\b[A-Z]{1,3}-\d+\b|claude|openai|five_hour|undefined|null|NaN/i);
  }
}

const run = (id: string, limits: unknown, kind: string | null = 'claude-code') => ({ id, kind: 'model_run', data: {
  role: 'build', provider_kind: kind, model_id: 'm', effort: 'medium', started_at: T0 - MIN, ended_at: T0, cost_usd: null, cost_estimated: false,
  tokens_in: 1, tokens_out: 1, tokens_cache: null, state: 'ok', ...(limits === undefined ? {} : { limits }),
} });

test('a reported sample is stored once, at the end of the run; a report without samples is still valid', (t) => {
  const w = world(); t.after(w.s.close);
  w.assign('N-1', 'claude-code');
  const job = w.claim()!;
  const limits = [{ window: 'week', used_pct: 30, resets_at: RESETS }, { window: 'five_hour', used_pct: 12 }];
  assert.equal(storeEvents(w.ctx, w.m.machine_id, job.id, [run('00000000-0000-4000-8000-000000000001', limits)]), 1);
  assert.equal(storeEvents(w.ctx, w.m.machine_id, job.id, [run('00000000-0000-4000-8000-000000000001', limits)]), 0, 'a replay stores nothing');
  const rows = all<any>(w.s.db, 'SELECT * FROM limit_samples ORDER BY "window"');
  assert.deepEqual(rows.map((r) => [r.provider_id, r.window, r.used_pct, r.resets_at, r.at]), [['v-claude-code', 'five_hour', 12, null, T0], ['v-claude-code', 'week', 30, RESETS, T0]]);
  assert.equal(storeEvents(w.ctx, w.m.machine_id, job.id, [run('00000000-0000-4000-8000-000000000002', undefined)]), 1);
  assert.equal(all(w.s.db, 'SELECT 1 FROM limit_samples').length, 2);
  assert.throws(() => storeEvents(w.ctx, w.m.machine_id, job.id, [run('00000000-0000-4000-8000-000000000003', [{ window: 'month', used_pct: 1 }])]), techMatches(/usage figures/));
  assert.throws(() => storeEvents(w.ctx, w.m.machine_id, job.id, [run('00000000-0000-4000-8000-000000000004', Array.from({ length: 11 }, () => ({ window: 'week', used_pct: 1 })))]), techMatches(/usage figures/));
  assert.equal(all(w.s.db, 'SELECT 1 FROM model_runs').length, 2, 'a bad batch stores nothing');
});

test('with no provider row, nothing is stored', (t) => {
  const w = world(); t.after(w.s.close);
  const job = w.claim()!;
  assert.equal(storeEvents(w.ctx, w.m.machine_id, job.id, [run('00000000-0000-4000-8000-000000000001', [{ window: 'week', used_pct: 30, resets_at: RESETS }], 'claude-code')]), 1);
  assert.equal(storeEvents(w.ctx, w.m.machine_id, job.id, [run('00000000-0000-4000-8000-000000000002', [{ window: 'week', used_pct: 30, resets_at: RESETS }], null)]), 1);
  assert.equal(all(w.s.db, 'SELECT 1 FROM limit_samples').length, 0);
});

test('a steady loop ahead of its line starts nothing, says why, and starts exactly at the named time', (t) => {
  const w = world(); t.after(w.s.close);
  w.assign('N-1', 'claude-code'); w.sample('claude-code', 30);
  assert.equal(w.claim(), null);
  const p = w.wait('N-1');
  assert.equal(p.phase, 'waiting_start'); assert.equal(p.cause_code, 'waiting_pace');
  assert.equal(p.cause_tech, 'steady pace: 30% of 25% used · next start 02:48 on Monday');
  assert.equal(p.cause_plain, 'Keeping a steady pace, so the AI plan lasts all week: 30% of the weekly limit is used, and this loop may use 25% by now, so the next task starts at 02:48 on Monday.');
  w.c.now = NEXT - 1; assert.equal(w.claim(), null);
  assert.equal(all(w.s.db, "SELECT 1 FROM phases WHERE cause_code='waiting_pace' AND task_id='N-1'").length, 2, 'only the time of the line changed the wait');
  w.c.now = NEXT;
  assert.equal(kindOf(w.claim()), 'build');
  assert.equal(w.wait('N-1').phase, 'building');
  assertWaits(w);
});

test('the time is written with the weekday only when it is not today', (t) => {
  const w = world(); t.after(w.s.close);
  w.sample('claude-code', 30); w.assign('N-1', 'claude-code');
  w.c.now = NEXT - 60 * MIN; // Monday 01:48, and the sample is older but still the latest
  assert.equal(w.claim(), null);
  assert.match(w.wait('N-1').cause_plain, /starts at 02:48\.$/);
});

test('a share of nothing says the loop may not use the plan, with no time', (t) => {
  const w = world({ share: 0 }); t.after(w.s.close);
  w.assign('N-1', 'claude-code'); w.sample('claude-code', 5);
  assert.equal(w.claim(), null);
  assert.equal(w.wait('N-1').cause_code, 'waiting_pace');
  assert.equal(w.wait('N-1').cause_plain, 'This loop may not use the AI plan at all, so nothing starts.');
  w.c.now = RESETS; assert.equal(kindOf(w.claim()), 'build', 'the week is over');
});

test('a fast loop ignores the line, but waits at 100 percent until the reset', (t) => {
  const w = world({ goal: 'fast' }); t.after(w.s.close);
  w.assign('N-1', 'claude-code'); w.sample('claude-code', 90);
  const first = w.claim()!;
  assert.equal(kindOf(first), 'build', 'far ahead of the line, and it starts');
  w.finish(first, { outcome: 'error', files_changed: [] } as JobResult);
  w.sample('claude-code', 100, RESETS, T0 + MIN); w.c.now = T0 + MIN;
  assert.equal(w.claim(), null);
  const p = w.wait('N-1');
  assert.equal(p.phase, 'waiting_limit'); assert.equal(p.cause_code, 'waiting_limit');
  assert.equal(p.cause_plain, "Waiting for the AI plan's usage limit to reset at 22:00 on Wednesday.");
  assert.match(p.cause_tech, /until 22:00 on Wednesday/);
  w.c.now = RESETS - 1; assert.equal(w.claim(), null);
  w.c.now = RESETS; assert.equal(kindOf(w.claim()), 'build');
  assertWaits(w);
});

test('a queued review is held by the pace and handed out at the named time; merges and checks go on', (t) => {
  const w = world(); t.after(w.s.close);
  w.assign('N-1', 'claude-code');
  w.toReview();
  w.sample('claude-code', 30);
  assert.equal(w.claim(), null);
  assert.equal(one<any>(w.s.db, "SELECT state FROM jobs WHERE kind='review'").state, 'queued');
  assert.equal(one<any>(w.s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'review');
  assert.equal(w.wait('N-1').cause_code, 'waiting_pace');
  assert.match(w.wait('N-1').cause_plain, /starts at 02:48 on Monday\.$/);
  // Merge and checks jobs are not held.
  addTask(w.s.db, 'N-9', 9, { files: ['nine'] });
  w.s.db.prepare("INSERT INTO jobs (id, kind, project_id, task_id, attempt_id, machine_id, state, priority, payload, created_at) SELECT 'm1','merge',project_id,task_id,attempt_id,machine_id,'queued',priority,payload,created_at FROM jobs WHERE kind='review'").run();
  assert.equal(w.claim()!.id, 'm1');
  w.c.now = NEXT - 1; assert.equal(w.claim(), null);
  w.c.now = NEXT;
  const review = w.claim()!;
  assert.equal(kindOf(review), 'review'); assert.equal(taskOf(review), 'N-1');
  assert.equal(w.wait('N-1').phase, 'review');
  w.finish(review, PASS);
  assertWaits(w);
});

test('no sample, no reset time, or a sample from a finished week holds nothing', (t) => {
  const none = world(); t.after(none.s.close);
  assert.equal(kindOf(none.claim()), 'build', 'no sample');
  const noReset = world(); t.after(noReset.s.close);
  noReset.assign('N-1', 'claude-code'); noReset.sample('claude-code', 99, null);
  assert.equal(kindOf(noReset.claim()), 'build', 'no reset time');
  const old = world(); t.after(old.s.close);
  old.assign('N-1', 'claude-code'); old.sample('claude-code', 99, T0 - 1);
  assert.equal(kindOf(old.claim()), 'build', 'a week that has ended');
  const other = world(); t.after(other.s.close);
  other.assign('N-1', 'claude-code'); other.sample('openai-compat', 99);
  assert.equal(kindOf(other.claim()), 'build', "another provider's figures say nothing about this one");
  const fiveHour = world(); t.after(fiveHour.s.close);
  fiveHour.assign('N-1', 'claude-code'); fiveHour.sample('claude-code', 99, RESETS, T0, 'five_hour');
  assert.equal(kindOf(fiveHour.claim()), 'build', 'only the weekly figure counts');
});

test('only the latest figure of a provider counts, and a task with no provider takes the highest of the providers', (t) => {
  const w = world(); t.after(w.s.close);
  w.sample('claude-code', 90, RESETS, T0 - 2 * MIN); w.sample('claude-code', 10, RESETS, T0 - MIN);
  w.sample('openai-compat', 20, RESETS, T0 - MIN);
  assert.equal(kindOf(w.claim()), 'build', 'the highest latest figure is 20, under the 25 the loop may have used');
  const h = world(); t.after(h.s.close);
  h.sample('claude-code', 10); h.sample('openai-compat', 30);
  assert.equal(h.claim(), null, 'the highest latest figure is 30');
  assert.equal(h.wait('N-1').cause_code, 'waiting_pace');
  const own = world(); t.after(own.s.close);
  own.assign('N-1', 'claude-code'); own.sample('claude-code', 10); own.sample('openai-compat', 30);
  assert.equal(kindOf(own.claim()), 'build', 'a task with a provider looks only at its own');
});

test('a held review takes no engineer: work for a provider that is not held starts', async (t) => {
  for (const by of ['pace', 'limit'] as const) {
    await t.test(`held by ${by}`, (tt) => {
      const w = world({ engineersMax: 3 }); tt.after(w.s.close);
      w.assign('N-1', 'claude-code');
      addTask(w.s.db, 'N-2', 2, { files: ['two'] }); w.assign('N-2', 'openai-compat');
      addTask(w.s.db, 'N-3', 3, { files: ['three'], priority: 'low' }); w.assign('N-3', 'claude-code');
      const builds = [w.claim()!, w.claim()!, w.claim()!];
      const of = (id: string) => builds.find((j) => taskOf(j) === id)!;
      w.finish(of('N-2'), { outcome: 'error', files_changed: [] } as JobResult);
      w.finish(of('N-1'), BUILD_OK); w.finish(w.claim()!, { outcome: 'passed' });
      if (by === 'limit') w.finish(of('N-3'), { outcome: 'limit', files_changed: [], limit: { window: 'five_hour', tech: 'limit', resets_at: T0 + 90 * MIN } });
      else { w.finish(of('N-3'), { outcome: 'error', files_changed: [] } as JobResult); w.sample('claude-code', 30); }
      w.s.db.prepare("UPDATE tasks SET stage='ready', stage_since=? WHERE id='N-2'").run(T0);
      w.s.db.prepare("UPDATE loops SET engineers_max=1").run();
      w.c.now = T0 + MIN;
      const next = w.claim();
      assert.equal(kindOf(next), 'build'); assert.equal(taskOf(next), 'N-2', 'a task on a provider that is not held is claimed');
      assert.equal(one<any>(w.s.db, "SELECT state FROM jobs WHERE kind='review'").state, 'queued');
      assert.equal(w.wait('N-1').cause_code, by === 'pace' ? 'waiting_pace' : 'waiting_limit');
    });
  }
});

test('a review that is running, or queued only for a free slot, still takes an engineer', (t) => {
  const w = world({ engineersMax: 1 }); t.after(w.s.close);
  w.assign('N-1', 'claude-code');
  addTask(w.s.db, 'N-2', 2, { files: ['two'] }); w.assign('N-2', 'openai-compat');
  w.toReview();
  // Queued, and nothing holds it: it is taken at once, so it is running; the other task waits for a free engineer.
  const review = w.claim()!;
  assert.equal(kindOf(review), 'review');
  assert.equal(w.claim(), null);
  assert.equal(w.wait('N-2').phase, 'waiting_slot');
  assertWaits(w);
});
