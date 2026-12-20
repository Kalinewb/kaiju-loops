// The Insights figures, from rows written to reproduce the example figures of docs/design/screens.md.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  attemptsMergedShare, costPerMergedTask, failureReasons, latestLimitSamples, mergedPerDay, mergedPerProject,
  spendByTemplate, spendOnUnmergedWork, timeByPhase,
} from '../server/insights.ts';
import { setup } from './helpers/server.ts';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const SINCE = Date.parse('2026-12-15T00:00:00Z');
const UNTIL = Date.parse('2026-12-20T23:00:00Z');
const RANGE = { since: SINCE, until: UNTIL };

/** Two projects, Notch and Kaiju Planner, and short ways to write their records. */
function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  const db = s.db;
  let id = 0;
  const run = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);
  for (const [p, key, name, at] of [['n', 'N', 'Notch', 1], ['k', 'C', 'Kaiju Planner', 2]] as const) {
    run('INSERT INTO projects (id, key, name, created_at) VALUES (?,?,?,?)', p, key, name, at);
  }
  const task = (project: string, mergedAt: number | null = null) => {
    const taskId = `t${++id}`;
    run("INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, checks, merged_at, created_at, updated_at) VALUES (?,?,?,?,?,0,?,?,0,0)",
      taskId, project, id, taskId, mergedAt === null ? 'ready' : 'merged', '[{"cmd":"true","expect":"exit0"}]', mergedAt);
    return taskId;
  };
  const attempt = (taskId: string, outcome: string, o: { counted?: boolean; code?: string | null; endedAt?: number | null } = {}) => {
    const attemptId = `a${++id}`;
    run('INSERT INTO attempts (id, task_id, n, started_at, ended_at, outcome, counted, fail_code) VALUES (?,?,?,?,?,?,?,?)',
      attemptId, taskId, id, SINCE, o.endedAt === undefined ? SINCE + HOUR : o.endedAt, outcome, o.counted === false ? 0 : 1, o.code === undefined ? (outcome === 'merged' ? null : outcome) : o.code);
    return attemptId;
  };
  const person = (project: string, template: string) => {
    const personId = `${project}-${template}`;
    run('INSERT OR IGNORE INTO people (id, project_id, template, name) VALUES (?,?,?,?)', personId, project, template, template);
    return personId;
  };
  const spend = (project: string, usd: number | null, o: { attemptId?: string; personId?: string; at?: number } = {}) =>
    run("INSERT INTO model_runs (id, project_id, attempt_id, person_id, role, started_at, cost_usd) VALUES (?,?,?,?,'build',?,?)",
      `r${++id}`, project, o.attemptId ?? null, o.personId ?? null, o.at ?? SINCE + HOUR, usd);
  const phase = (project: string, name: string, from: number, to: number | null) =>
    run('INSERT INTO phases (id, project_id, phase, cause_code, cause_plain, started_at, ended_at) VALUES (?,?,?,?,?,?,?)', `ph${++id}`, project, name, name, 'Waiting.', from, to);
  return { db, run, task, attempt, person, spend, phase };
}
type World = ReturnType<typeof world>;

const times = (n: number, make: () => unknown) => { for (let i = 0; i < n; i++) make(); };
const byName = <T extends { name: string }>(figure: { projects: T[] }) => Object.fromEntries(figure.projects.map((p) => [p.name, p])) as { Notch: T; 'Kaiju Planner': T };
const pct = (share: number | null) => (share === null ? null : Math.round(share * 100));

/** One project's tasks: `merged` merged ones with an attempt each, and the rest of its counted attempts on an open task. */
function tasks(w: World, project: string, merged: number, attempts: number) {
  const done = Array.from({ length: merged }, () => w.attempt(w.task(project, SINCE + HOUR), 'merged'));
  const open = w.task(project);
  const failed = Array.from({ length: attempts - merged }, () => w.attempt(open, 'checks_failed'));
  return { done, failed };
}

test('the four tiles: merged, share of attempts that merged, cost per merged task, spend that did not merge', (t) => {
  const w = world(t);
  const n = tasks(w, 'n', 43, 174);
  const k = tasks(w, 'k', 94, 165);
  // Notch: $226 in all, $118 of it on attempts, $41 of that on work that did not merge.
  w.spend('n', 77, { attemptId: n.done[0] });
  w.spend('n', 41, { attemptId: n.failed[0] });
  w.spend('n', 108);
  w.spend('k', 153, { attemptId: k.done[0] });
  w.spend('k', 2, { attemptId: k.failed[0] });
  w.spend('k', 52.74);
  // Before the date, without a price, or not counted: none of these move a figure.
  w.task('n', SINCE - 1);
  w.spend('n', 500, { at: SINCE - 1 });
  w.spend('n', null);
  w.attempt(w.task('n'), 'limit', { counted: false });
  w.attempt(w.task('n'), 'merged', { endedAt: SINCE - 1 });

  const merged = mergedPerProject(w.db, RANGE);
  assert.equal(merged.total, 137);
  assert.deepEqual([byName(merged).Notch.merged, byName(merged)['Kaiju Planner'].merged], [43, 94]);

  const share = byName(attemptsMergedShare(w.db, RANGE));
  assert.deepEqual([pct(share.Notch.share), share.Notch.basis], [25, 174]);
  assert.deepEqual([pct(share['Kaiju Planner'].share), share['Kaiju Planner'].basis], [57, 165]);

  const cost = byName(costPerMergedTask(w.db, RANGE));
  assert.equal(cost.Notch.usdPerTask?.toFixed(2), '5.26');
  assert.equal(cost['Kaiju Planner'].usdPerTask?.toFixed(2), '2.21');

  const unmerged = byName(spendOnUnmergedWork(w.db, RANGE));
  assert.deepEqual([unmerged.Notch.unmergedUsd, unmerged.Notch.totalUsd], [41, 118]);
  assert.deepEqual([unmerged['Kaiju Planner'].unmergedUsd, unmerged['Kaiju Planner'].totalUsd], [2, 155]);
});

test('time per phase: the design’s bar, with the hours asleep shown or left out', (t) => {
  const w = world(t);
  const at = SINCE + DAY;
  w.phase('n', 'waiting_start', at, at + 30 * HOUR);
  w.phase('n', 'waiting_slot', at, at + 19 * HOUR);
  w.phase('n', 'building', at, at + 5 * HOUR);
  w.phase('n', 'waiting_tests', at, at + 40 * HOUR);
  w.phase('n', 'tests', at, at + 5 * HOUR);
  w.phase('n', 'review', at, at + HOUR);
  w.phase('n', 'asleep', at, at + 100 * HOUR);
  w.phase('k', 'building', at, at + 62 * HOUR);
  w.phase('k', 'waiting_start', at, at + 38 * HOUR);

  const awake = byName(timeByPhase(w.db, RANGE, { asleep: false }));
  assert.deepEqual(awake.Notch.groups.map((g) => [g.group, pct(g.share)]), [['waiting', 49], ['building', 5], ['tests', 45], ['review', 1], ['held', 0]]);
  assert.equal(awake.Notch.totalMs, 100 * HOUR);
  assert.equal(awake.Notch.phases.find((p) => p.phase === 'asleep'), undefined);
  assert.equal(awake.Notch.basis, 6);
  assert.equal(pct(awake['Kaiju Planner'].groups.find((g) => g.group === 'building')!.share), 62);

  const all = timeByPhase(w.db, RANGE, { asleep: true });
  assert.equal(all.includesAsleep, true);
  assert.equal(byName(all).Notch.totalMs, 200 * HOUR);
  assert.equal(pct(byName(all).Notch.groups.find((g) => g.group === 'asleep')!.share), 50);
  assert.equal(pct(byName(all).Notch.phases.find((p) => p.phase === 'building')!.share), 3);
});

test('time per phase is cut to the range, and an open phase counts up to "until"', (t) => {
  const w = world(t);
  w.phase('n', 'building', SINCE - HOUR, SINCE + HOUR);
  w.phase('n', 'tests', UNTIL - 2 * HOUR, null);
  w.phase('n', 'review', SINCE - 2 * HOUR, SINCE);
  const notch = byName(timeByPhase(w.db, RANGE, { asleep: true })).Notch;
  assert.deepEqual(notch.phases.map((p) => [p.phase, p.ms]), [['building', HOUR], ['tests', 2 * HOUR]]);
  assert.equal(notch.basis, 2);
});

test('merged each day: the design’s bars, with the empty days', (t) => {
  const w = world(t);
  [20, 2, 0, 0, 21, 6].forEach((n, i) => times(n, () => w.task('n', SINCE + i * DAY + 12 * HOUR)));
  const notch = byName(mergedPerDay(w.db, RANGE)).Notch;
  assert.deepEqual(notch.days, [20, 2, 0, 0, 21, 6].map((merged, i) => ({ day: `2026-12-${15 + i}`, merged })));
  assert.equal(notch.basis, 49);
});

test('a day is the reader’s day, not the UTC one', (t) => {
  const w = world(t);
  w.task('n', Date.parse('2026-12-16T23:30:00Z'));
  const day = (timeZone?: string) => byName(mergedPerDay(w.db, RANGE, { timeZone })).Notch.days.find((d) => d.merged === 1)?.day;
  assert.equal(day(), '2026-12-16');
  assert.equal(day('Europe/Oslo'), '2026-12-17');
});

test('why attempts fail: the design’s two lists, largest first, in both wordings', (t) => {
  const w = world(t);
  const n = w.task('n');
  const k = w.task('k');
  times(25, () => w.attempt(n, 'requeued_red', { counted: false }));
  times(18, () => w.attempt(n, 'checks_failed'));
  times(13, () => w.attempt(n, 'guard_blocked'));
  times(9, () => w.attempt(n, 'review_blocked'));
  times(14, () => w.attempt(k, 'review_blocked'));
  times(11, () => w.attempt(k, 'guard_blocked'));
  times(2, () => w.attempt(k, 'checks_failed'));
  times(2, () => w.attempt(k, 'conflict'));
  // Nobody's failure.
  for (const outcome of ['limit', 'lost', 'stopped', 'env_failed', 'needs_you']) w.attempt(n, outcome, { counted: false });
  w.attempt(n, 'merged');

  const why = byName(failureReasons(w.db, RANGE));
  const list = (p: typeof why.Notch) => p.reasons.map((x) => [x.plain, x.attempts]);
  assert.deepEqual(list(why.Notch), [['Waited because the main line was red', 25], ['Tests', 18], ['Change rules', 13], ['Review', 9]]);
  assert.deepEqual(list(why['Kaiju Planner']), [['Review', 14], ['Change rules', 11], ['Tests', 2], ['Merge conflict', 2]]);
  assert.equal(why.Notch.basis, 65);
  assert.ok(why.Notch.reasons.every((x) => x.tech && x.code));
});

test('a failure recorded with its own code keeps it, and an unknown code still has a plain name', (t) => {
  const w = world(t);
  const n = w.task('n');
  w.attempt(n, 'checks_failed', { code: 'build_failed' });
  w.attempt(n, 'checks_failed', { code: 'from_a_newer_version' });
  w.attempt(n, 'conflict', { code: null });
  assert.deepEqual(byName(failureReasons(w.db, RANGE)).Notch.reasons.map((x) => [x.code, x.plain]),
    [['build_failed', 'No usable change'], ['conflict', 'Merge conflict'], ['from_a_newer_version', 'Something else']]);
});

test('who spends the money: the design’s shares of $226 by person template', (t) => {
  const w = world(t);
  const shares: [string, number][] = [['engineer', 43], ['lead', 17], ['reviewer', 9], ['designer', 8], ['polish', 6], ['pm', 6], ['sync', 5], ['qa', 5], ['tester', 1]];
  for (const [template, share] of shares) w.spend('n', 226 * share / 100, { personId: w.person('n', template) });
  const notch = byName(spendByTemplate(w.db, RANGE)).Notch;
  assert.equal(Math.round(notch.totalUsd), 226);
  assert.equal(notch.basis, 9);
  assert.deepEqual(Object.fromEntries(notch.templates.map((x) => [x.template, pct(x.share)])), Object.fromEntries(shares));
  assert.equal(notch.templates[0].template, 'engineer');
  w.spend('n', 1);
  assert.ok(byName(spendByTemplate(w.db, RANGE)).Notch.templates.some((x) => x.template === null && x.usd === 1));
});

test('the latest limit sample of each provider and window', (t) => {
  const w = world(t);
  w.run("INSERT INTO providers (id, kind, name, created_at) VALUES ('c','claude-code','Claude',0)");
  const sample = (window: string, used: number, at: number) => w.run('INSERT INTO limit_samples (provider_id, "window", used_pct, resets_at, at) VALUES (?,?,?,?,?)', 'c', window, used, at + HOUR, at);
  sample('week', 50, SINCE - DAY);
  sample('week', 66, SINCE - HOUR);
  sample('five_hour', 10, SINCE);
  sample('five_hour', 31, SINCE + HOUR);
  sample('five_hour', 90, UNTIL + 1);
  const latest = latestLimitSamples(w.db, RANGE);
  assert.deepEqual(latest.samples.map((x) => [x.provider, x.window, x.usedPct, x.resetsAt]),
    [['Claude', 'week', 66, SINCE], ['Claude', 'five_hour', 31, SINCE + 2 * HOUR]]);
  assert.equal(latest.basis, 2);
  assert.equal(latest.note, null);
});

test('the project filter leaves only that project in every figure', (t) => {
  const w = world(t);
  const n = tasks(w, 'n', 1, 2);
  const k = tasks(w, 'k', 2, 3);
  w.spend('n', 3, { attemptId: n.failed[0] });
  w.spend('k', 5, { attemptId: k.failed[0] });
  w.phase('n', 'building', SINCE, SINCE + HOUR);
  w.phase('k', 'building', SINCE, SINCE + HOUR);
  const only = { ...RANGE, projectId: 'k' };
  assert.equal(mergedPerProject(w.db, only).total, 2);
  for (const figure of [mergedPerProject(w.db, only), attemptsMergedShare(w.db, only), costPerMergedTask(w.db, only), spendOnUnmergedWork(w.db, only),
    timeByPhase(w.db, only, { asleep: true }), mergedPerDay(w.db, only), failureReasons(w.db, only), spendByTemplate(w.db, only)]) {
    assert.deepEqual(figure.projects.map((p) => [p.name, p.basis > 0]), [['Kaiju Planner', true]]);
  }
  assert.equal(costPerMergedTask(w.db, only).projects[0].usdPerTask, 2.5);
});

test('with no records every figure says so, and nothing is divided by zero', (t) => {
  const w = world(t);
  const merged = mergedPerProject(w.db, RANGE);
  const figures = [
    merged, ...merged.projects,
    ...attemptsMergedShare(w.db, RANGE).projects, ...costPerMergedTask(w.db, RANGE).projects, ...spendOnUnmergedWork(w.db, RANGE).projects,
    ...timeByPhase(w.db, RANGE, { asleep: true }).projects, ...mergedPerDay(w.db, RANGE).projects, ...failureReasons(w.db, RANGE).projects,
    ...spendByTemplate(w.db, RANGE).projects, latestLimitSamples(w.db, RANGE),
  ];
  for (const f of figures) {
    assert.equal(f.basis, 0);
    assert.ok(f.note?.code && f.note.tech && f.note.plain);
    assert.notEqual(f.note.tech, f.note.plain);
  }
  assert.equal(attemptsMergedShare(w.db, RANGE).projects[0].share, null);
  assert.equal(costPerMergedTask(w.db, RANGE).projects[0].usdPerTask, null);
  assert.ok(timeByPhase(w.db, RANGE, { asleep: true }).projects[0].groups.every((g) => g.share === null));
  assert.doesNotMatch(JSON.stringify(figures), /NaN|Infinity/);
});

test('a merged task with no recorded spend has no cost figure, not $0', (t) => {
  const w = world(t);
  w.task('n', SINCE);
  const notch = byName(costPerMergedTask(w.db, RANGE)).Notch;
  assert.deepEqual([notch.merged, notch.usdPerTask, notch.note?.code], [1, null, 'no_merged_cost']);
});
