// Sample data, the run records: what Insights, the test queue and the usage meters show, made up, removable, and never
// in the way of real work.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { openDb } from '../server/db.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { claimWork } from '../server/engine/claim.ts';
import { checkDurations, median } from '../server/engine/queue.ts';
import { addSampleBoard } from '../server/engine/sample-board.ts';
import { addSampleProjects, readSampleMarker, removeSampleData } from '../server/engine/sample-projects.ts';
import { addSampleRuns } from '../server/engine/sample-runs.ts';
import { usd } from '../shared/insights.ts';
import type { InsightsAnswer } from '../shared/insights.ts';
import { all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

/** Noon, so that the merges of "today" are today in any time zone the test runs in. */
const NOW = new Date(2031, 4, 14, 12, 0).getTime();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function fill(db: DatabaseSync) {
  addSampleProjects(db, NOW);
  addSampleBoard(db, NOW);
  return addSampleRuns(db, NOW);
}
function filled(): DatabaseSync {
  const db = openDb(':memory:');
  assert.equal(fill(db).added, true);
  return db;
}

const tables = (db: DatabaseSync) => all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((t) => t.name);
const counts = (db: DatabaseSync) => Object.fromEntries(tables(db).map((t) => [t, one<{ n: number }>(db, `SELECT count(*) AS n FROM "${t}"`).n]));
const dump = (db: DatabaseSync) => Object.fromEntries(tables(db).map((t) => [t, all(db, `SELECT * FROM "${t}"`).map((r) => JSON.stringify(r)).sort()]));

/** A provider of the owner's, with a figure for each window. */
function ownProvider(db: DatabaseSync, fiveHour: number, week: number): void {
  db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('mine', 'claude-code', 'Claude', 0)").run();
  const sample = db.prepare("INSERT INTO limit_samples (provider_id, \"window\", used_pct, resets_at, at) VALUES ('mine',?,?,?,?)");
  sample.run('five_hour', fiveHour, NOW + HOUR, NOW - HOUR);
  sample.run('week', week, NOW + DAY, NOW - HOUR);
}

async function server(t: TestContext) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  seedPresets(s.db);
  return s;
}

test('without sample attempts it refuses in plain words and writes nothing', () => {
  const db = openDb(':memory:');
  seedPresets(db);
  for (const prepare of [() => {}, () => { addSampleProjects(db, NOW); }]) {
    prepare();
    const before = dump(db);
    const answer = addSampleRuns(db, NOW);
    assert.ok(!answer.added);
    assert.equal(answer.code, 'sample_no_attempts');
    assert.ok(answer.tech);
    assert.equal(answer.plain, 'There is no sample work yet, so there are no past runs to add.');
    assert.deepEqual(dump(db), before);
  }
});

test('adding the figures a second time is refused and changes nothing', () => {
  const db = filled();
  const before = dump(db);
  const answer = addSampleRuns(db, NOW + HOUR);
  assert.ok(!answer.added);
  assert.equal(answer.code, 'sample_runs_present');
  assert.deepEqual(dump(db), before);
});

interface Run { project_id: string; role: string; state: string; cost_usd: number; tokens_in: number; tokens_out: number; tokens_cache: number; started_at: number; ended_at: number; provider_id: string }

test('every attempt has a model run, every job of each team appears, and the runs spread over six days', () => {
  const db = filled();
  assert.equal(all(db, "SELECT 1 FROM attempts a WHERE NOT EXISTS (SELECT 1 FROM model_runs m WHERE m.attempt_id=a.id AND m.role='build')").length, 0);
  const idle = all(db, 'SELECT p.project_id, p.template FROM people p WHERE NOT EXISTS (SELECT 1 FROM model_runs m WHERE m.person_id=p.id AND m.project_id=p.project_id)');
  assert.deepEqual(idle, []);
  const runs = all<Run>(db, 'SELECT * FROM model_runs');
  assert.deepEqual([...new Set(runs.map((r) => r.role))].sort(), ['build', 'lead', 'review', 'triage']);
  assert.deepEqual([...new Set(runs.map((r) => r.state))].sort(), ['error', 'limit', 'ok', 'timeout']);
  for (const r of runs) {
    assert.equal(r.provider_id, 'sample-ai');
    assert.ok(r.cost_usd > 0 && r.cost_usd < 10, `cost ${r.cost_usd}`);
    assert.ok(r.tokens_in > 0 && r.tokens_out > 0 && r.tokens_cache > 0);
    assert.ok(r.started_at > NOW - 6 * DAY && r.started_at <= r.ended_at && r.ended_at <= NOW);
  }
  const days = new Set(runs.map((r) => Math.floor((NOW - r.started_at) / DAY)));
  assert.deepEqual([...days].sort(), [0, 1, 2, 3, 4, 5]);
});

test('tested attempts have test runs of every layer, some cached, one flaky, and each project has a typical time', () => {
  const db = filled();
  const untested = all(db, `SELECT a.id FROM attempts a WHERE a.outcome IN ('merged','checks_failed','review_blocked','conflict')
    AND NOT EXISTS (SELECT 1 FROM check_runs c WHERE c.attempt_id=a.id)`);
  assert.equal(untested.length, 0);
  const runs = all<{ layer: string; cached: number; flaky: number; ok: number; duration_ms: number }>(db, 'SELECT * FROM check_runs');
  assert.deepEqual([...new Set(runs.map((r) => r.layer))].sort(), ['affected', 'full', 'own', 'static']);
  assert.ok(runs.some((r) => r.cached === 1) && runs.some((r) => r.ok === 0));
  assert.equal(runs.filter((r) => r.flaky === 1).length, 1);
  const ran = runs.filter((r) => r.cached === 0).map((r) => r.duration_ms);
  assert.ok(Math.min(...ran) < 60_000 && Math.max(...ran) > 5 * 60_000);
  for (const project of readSampleMarker(db)!.projects) assert.ok(median(checkDurations(db, project))! > 0, project);
  // The jobs behind them are over, so no machine is ever handed one, and no task offers a log that is not there.
  assert.equal(all(db, "SELECT 1 FROM jobs WHERE state <> 'done' OR task_id IS NOT NULL OR ended_at > ?", NOW).length, 0);
});

test('both usage windows rise and reset in the future, under the sample provider the marker lists', () => {
  const db = filled();
  assert.deepEqual(readSampleMarker(db)!.providers, ['sample-ai']);
  assert.deepEqual({ ...one(db, "SELECT kind, name FROM providers WHERE id='sample-ai'") as object }, { kind: 'gemini-cli', name: 'Sample AI' });
  for (const window of ['five_hour', 'week']) {
    const samples = all<{ used_pct: number; resets_at: number; at: number }>(db, 'SELECT * FROM limit_samples WHERE "window"=? ORDER BY at', window);
    assert.ok(samples.length > 3);
    samples.forEach((s, i) => {
      assert.ok(s.at <= NOW && s.resets_at > NOW);
      if (i) assert.ok(s.used_pct > samples[i - 1]!.used_pct);
    });
  }
});

test('Insights has figures for every chart and a cost per merged task, and the meters show both windows', async (t) => {
  const s = await server(t);
  assert.equal(fill(s.db).added, true);
  const r = await s.call('GET', '/api/insights');
  assert.equal(r.status, 200);
  const { data, testRuns } = r.json as InsightsAnswer;
  assert.ok(data.merged.total > 0);
  assert.equal(data.merged.projects.length, 3);
  for (const p of data.share.projects) assert.ok(p.attempts > 0 && p.share !== null, p.name);
  for (const p of data.cost.projects) assert.ok(p.usdPerTask !== null && p.usdPerTask > 0, p.name);
  assert.ok(data.unmerged.projects.some((p) => p.unmergedUsd > 0));
  for (const p of data.time.projects) assert.ok(p.totalMs > 0, p.name);
  for (const p of data.perDay.projects) assert.equal(p.days.filter((d) => d.merged > 0).length, 6, p.name);
  for (const p of data.failures.projects) assert.ok(p.reasons.length > 0, p.name);
  for (const p of data.spend.projects) {
    assert.ok(p.templates.length > 1, p.name);
    assert.ok(p.templates.every((x) => x.template !== null), p.name);
  }
  for (const p of testRuns!) assert.ok(p.minutes !== null && p.samples > 0, p.projectId);
  const dollars = [
    ...data.cost.projects.flatMap((p) => [p.spentUsd, p.usdPerTask!]),
    ...data.unmerged.projects.flatMap((p) => [p.unmergedUsd, p.totalUsd]),
    ...data.spend.projects.flatMap((p) => [p.totalUsd, ...p.templates.map((x) => x.usd)]),
  ];
  for (const n of dollars) {
    assert.ok(Number.isFinite(n) && n >= 0, `${n}`);
    assert.match(usd(n), /^\$\d/);
  }
  assert.deepEqual((await s.call('GET', '/api/meters')).json, {
    week: { usedPct: 66, resetsAt: NOW + 3 * DAY, sample: true }, fiveHour: { usedPct: 42, resetsAt: NOW + 2 * HOUR, sample: true },
  });
});

test('the meters answer a real provider over a higher sample figure', async (t) => {
  const s = await server(t);
  ownProvider(s.db, 5, 7);
  fill(s.db);
  assert.deepEqual((await s.call('GET', '/api/meters')).json, {
    week: { usedPct: 7, resetsAt: NOW + DAY }, fiveHour: { usedPct: 5, resetsAt: NOW + HOUR },
  });
  // Once the real 5-hour window has ended there is no real figure for it, and only then is the sample one shown.
  s.db.prepare("UPDATE limit_samples SET resets_at=? WHERE provider_id='mine' AND \"window\"='five_hour'").run(NOW);
  assert.deepEqual((await s.call('GET', '/api/meters')).json, {
    week: { usedPct: 7, resetsAt: NOW + DAY }, fiveHour: { usedPct: 42, resetsAt: NOW + 2 * HOUR, sample: true },
  });
});

/** Fills the samples, pushes the sample figures to nearly used up, and asks for work for a real project. */
function claimBeside(own: number | null, goal: 'five_hour' | 'week' | 'steady') {
  const db = filled();
  if (own !== null) ownProvider(db, own, own);
  const full = db.prepare("INSERT INTO limit_samples (provider_id, \"window\", used_pct, resets_at, at) VALUES ('sample-ai',?,100,?,?)");
  for (const window of ['five_hour', 'week']) full.run(window, NOW + HOUR, NOW);
  const { machine_id } = joinMachine(db, 'Laptop', NOW);
  seedProject(db, machine_id);
  db.prepare("UPDATE loops SET goal=? WHERE project_id='p1'").run(goal);
  return claimWork(makeCtx(db, clock(NOW)), machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
}

test('a sample figure never holds real work, while a real figure still does', () => {
  for (const goal of ['five_hour', 'week', 'steady'] as const) {
    assert.equal(claimBeside(5, goal)?.payload.kind, 'build', `${goal} with a low real figure`);
    assert.equal(claimBeside(null, goal)?.payload.kind, 'build', `${goal} with sample figures only`);
    assert.equal(claimBeside(100, goal), null, `${goal} with a used-up real figure`);
  }
});

test('filling and then removing leaves every table as it was, the real provider and its figures included', () => {
  const db = openDb(':memory:');
  seedPresets(db);
  ownProvider(db, 5, 7);
  const before = counts(db);
  const own = dump(db);
  fill(db);
  assert.ok(counts(db).model_runs! > 0 && counts(db).check_runs! > 0);
  assert.equal(removeSampleData(db), true);
  assert.deepEqual(counts(db), before);
  assert.deepEqual(dump(db).providers, own.providers);
  assert.deepEqual(dump(db).limit_samples, own.limit_samples);
});
