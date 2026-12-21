// GET /api/insights: the figures of the Insights charts, for any project and time range. Reads only.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  attemptsMergedShare, costPerMergedTask, failureReasons, mergedPerDay, mergedPerProject, spendByTemplate,
  spendOnUnmergedWork, timeByPhase,
} from '../server/insights.ts';
import type { InsightsRange } from '../server/insights.ts';
import { setup } from './helpers/server.ts';

const HOUR = 3_600_000;
const DAY = 86_400_000;
const NOW = Date.parse('2026-12-20T23:00:00Z');
const SINCE = Date.parse('2026-12-15T00:00:00Z');

/** A server whose clock stands still at NOW, logged in, with two projects: Notch (key N) and Kaiju Planner (key C). */
async function world(t: TestContext, o: { projects?: boolean } = {}) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  const run = (sql: string, ...args: (string | number | null)[]) => s.db.prepare(sql).run(...args);
  let id = 0;
  if (o.projects !== false) {
    for (const [p, key, name, at] of [['n', 'N', 'Notch', 1], ['k', 'C', 'Kaiju Planner', 2]] as const) {
      run('INSERT INTO projects (id, key, name, created_at) VALUES (?,?,?,?)', p, key, name, at);
    }
    const task = (project: string, mergedAt: number | null) => {
      const taskId = `t${++id}`;
      run("INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, checks, merged_at, created_at, updated_at) VALUES (?,?,?,?,?,0,?,?,0,0)",
        taskId, project, id, taskId, mergedAt === null ? 'ready' : 'merged', '[{"cmd":"true","expect":"exit0"}]', mergedAt);
      return taskId;
    };
    const attempt = (taskId: string, outcome: string) => {
      const attemptId = `a${++id}`;
      run('INSERT INTO attempts (id, task_id, n, started_at, ended_at, outcome, counted, fail_code) VALUES (?,?,?,?,?,?,1,?)',
        attemptId, taskId, id, SINCE, SINCE + HOUR, outcome, outcome === 'merged' ? null : outcome);
      return attemptId;
    };
    const spend = (project: string, usd: number, attemptId: string, personId: string) =>
      run("INSERT INTO model_runs (id, project_id, attempt_id, person_id, role, started_at, cost_usd) VALUES (?,?,?,?,'build',?,?)",
        `r${++id}`, project, attemptId, personId, SINCE + HOUR, usd);
    const person = (project: string, template: string) => {
      run('INSERT OR IGNORE INTO people (id, project_id, template, name) VALUES (?,?,?,?)', `${project}-${template}`, project, template, template);
      return `${project}-${template}`;
    };
    // Notch: one merge just before midnight UTC on 17 Dec (22:30 in New York is later the same day; 23:30 UTC is 18 Dec in Tokyo).
    const near = Date.parse('2026-12-17T23:30:00Z');
    const m1 = attempt(task('n', near), 'merged');
    const m2 = attempt(task('n', SINCE + HOUR), 'merged');
    const open = task('n', null);
    const f1 = attempt(open, 'checks_failed'); attempt(open, 'review_blocked');
    spend('n', 10, m1, person('n', 'engineer')); spend('n', 4, f1, person('n', 'lead')); spend('n', 1, m2, person('n', 'engineer'));
    const k1 = attempt(task('k', SINCE + DAY), 'merged'); attempt(task('k', null), 'checks_failed');
    spend('k', 6, k1, person('k', 'engineer'));
    for (const [project, phase, hours] of [['n', 'building', 2], ['n', 'asleep', 3], ['k', 'review', 1]] as const) {
      run('INSERT INTO phases (id, project_id, phase, cause_code, cause_plain, started_at, ended_at) VALUES (?,?,?,?,?,?,?)',
        `ph${++id}`, project, phase, phase, 'x', SINCE, SINCE + hours * HOUR);
    }
  }
  const get = (query = '') => s.call('GET', `/api/insights${query}`);
  return { s, get };
}

const rangeOf = (since: number, projectId?: string): InsightsRange => ({ since, until: NOW, ...(projectId ? { projectId } : {}) });

test('the body equals what the read functions return for the same range', async (t) => {
  const { s, get } = await world(t);
  const r = await get(`?since=${SINCE}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.since, SINCE);
  assert.equal(r.json.until, NOW);
  assert.equal(r.json.asleep, false);
  const range = rangeOf(SINCE);
  assert.deepEqual(r.json.data.merged, mergedPerProject(s.db, range));
  assert.deepEqual(r.json.data.failures, failureReasons(s.db, range));
  assert.deepEqual(r.json.data.spend, spendByTemplate(s.db, range));
  assert.deepEqual(r.json.data.share, attemptsMergedShare(s.db, range));
  assert.deepEqual(r.json.data.cost, costPerMergedTask(s.db, range));
  assert.deepEqual(r.json.data.unmerged, spendOnUnmergedWork(s.db, range));
  assert.deepEqual(r.json.data.time, timeByPhase(s.db, range, { asleep: false }));
  assert.deepEqual(r.json.data.perDay, mergedPerDay(s.db, range));
  assert.equal(r.json.data.merged.total, 3);
});

test('without since the range starts seven days before the clock', async (t) => {
  const { s, get } = await world(t);
  const r = await get();
  assert.equal(r.json.since, NOW - 7 * DAY);
  assert.deepEqual(r.json.data.merged, mergedPerProject(s.db, rangeOf(NOW - 7 * DAY)));
});

test('project by id or by key limits every figure to that project; all and no project mean every project', async (t) => {
  const { s, get } = await world(t);
  const byId = await get(`?since=${SINCE}&project=k`);
  const byKey = await get(`?since=${SINCE}&project=C`);
  assert.deepEqual(byKey.json, byId.json);
  const range = rangeOf(SINCE, 'k');
  assert.deepEqual(byId.json.data.merged, mergedPerProject(s.db, range));
  assert.deepEqual(byId.json.data.spend, spendByTemplate(s.db, range));
  for (const figure of Object.values(byId.json.data) as { projects: { projectId: string }[] }[]) {
    assert.deepEqual(figure.projects.map((p) => p.projectId), ['k']);
  }
  assert.equal(byId.json.data.merged.total, 1);
  const all = await get(`?since=${SINCE}&project=all`);
  assert.deepEqual(all.json, (await get(`?since=${SINCE}`)).json);
  assert.deepEqual(all.json.data.merged.projects.map((p: { projectId: string }) => p.projectId), ['n', 'k']);
});

test('asleep=1 counts the time machines were asleep', async (t) => {
  const { s, get } = await world(t);
  const without = await get(`?since=${SINCE}`);
  const withSleep = await get(`?since=${SINCE}&asleep=1`);
  assert.equal(without.json.data.time.includesAsleep, false);
  assert.equal(withSleep.json.data.time.includesAsleep, true);
  assert.equal(withSleep.json.asleep, true);
  assert.deepEqual(withSleep.json.data.time, timeByPhase(s.db, rangeOf(SINCE), { asleep: true }));
  assert.notDeepEqual(withSleep.json.data.time, without.json.data.time);
});

test('tz moves a merge near midnight to the other day in perDay', async (t) => {
  const { get } = await world(t);
  const merges = (r: { json: any }, day: string) => r.json.data.perDay.projects.find((p: any) => p.projectId === 'n').days.find((d: any) => d.day === day).merged;
  const utc = await get(`?since=${SINCE}&project=n`);
  const tokyo = await get(`?since=${SINCE}&project=n&tz=Asia/Tokyo`);
  assert.equal(merges(utc, '2026-12-17'), 1);
  assert.equal(merges(utc, '2026-12-18'), 0);
  assert.equal(merges(tokyo, '2026-12-17'), 0);
  assert.equal(merges(tokyo, '2026-12-18'), 1);
});

test('jobNames maps each person template to its plain label', async (t) => {
  const { get } = await world(t);
  const { jobNames } = (await get()).json;
  assert.equal(jobNames.engineer, 'Engineer');
  assert.equal(jobNames['qa-tester'], 'QA tester');
});

test('a since that is not a whole number, or is later than now, is refused in plain words', async (t) => {
  const { get } = await world(t);
  for (const since of ['abc', '1.5', '', '1e3', `${NOW + 1}`]) {
    const r = await get(`?since=${since}`);
    assert.equal(r.status, 400, `since=${since}`);
    assert.match(r.json.error, /^VibMngr could not tell where to start counting\./);
  }
  assert.equal((await get(`?since=${NOW}`)).status, 200);
});

test('an unknown project is 404 and an unknown time zone is 400, and nothing changes', async (t) => {
  const { s, get } = await world(t);
  const before = s.db.prepare('SELECT (SELECT COUNT(*) FROM changes) AS c, (SELECT COUNT(*) FROM tasks) AS t').get();
  const missing = await get('?project=nope');
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error, 'This project is not in VibMngr any more. Choose another one.');
  const zone = await get('?tz=Mars/Base');
  assert.equal(zone.status, 400);
  assert.match(zone.json.error, /time zone/);
  assert.deepEqual(s.db.prepare('SELECT (SELECT COUNT(*) FROM changes) AS c, (SELECT COUNT(*) FROM tasks) AS t').get(), before);
});

test('a request without the login is refused like the other /api routes', async (t) => {
  const { s } = await world(t);
  const other = await s.read(await s.raw('/api/now'));
  const r = await s.read(await s.raw('/api/insights'));
  assert.equal(r.status, other.status);
  assert.equal(r.status, 401);
  assert.deepEqual(r.json, other.json);
});

test('with no projects at all the answer still has every key, with empty project lists', async (t) => {
  const { get } = await world(t, { projects: false });
  const r = await get();
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.json.data).sort(), ['cost', 'failures', 'merged', 'perDay', 'share', 'spend', 'time', 'unmerged']);
  for (const figure of Object.values(r.json.data) as { projects: unknown[] }[]) assert.deepEqual(figure.projects, []);
});
