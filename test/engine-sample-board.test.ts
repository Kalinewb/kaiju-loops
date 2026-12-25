// Sample data, the work: every task stage, every way an attempt ends and every wait, readable by the screens and removable.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { openDb } from '../server/db.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { OUTCOMES } from '../server/migrations/001-first.ts';
import { addSampleBoard } from '../server/engine/sample-board.ts';
import { addSampleProjects, readSampleMarker, removeSampleData } from '../server/engine/sample-projects.ts';
import { boardColumns } from '../shared/board.ts';
import { isWordCode, words } from '../shared/words.ts';
import { all, joinMachine, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

/** Noon, so that the merges of "today" are today in any time zone the test runs in. */
const NOW = new Date(2031, 4, 14, 12, 0).getTime();
const DAY = 86_400_000;
const STATIC = ['sample-northwind-shop', 'sample-ledger-api'];
const LIVE = 'sample-pocket-notes';
const STAGES = ['triage', 'ready', 'building', 'tests', 'review', 'merging', 'merged', 'held', 'dropped'];
const WAITS = ['waiting_start', 'waiting_tests', 'waiting_review', 'waiting_red', 'waiting_slot', 'waiting_overlap', 'waiting_limit', 'waiting_deps'];
/** The phases a task of each stage may have open. */
const OPEN: Record<string, string[]> = {
  triage: ['waiting_start'], ready: WAITS, building: ['building'], tests: ['tests', 'waiting_tests'], review: ['review', 'waiting_review'],
  merging: ['merging'], merged: [], held: ['held'], dropped: [],
};
const COUNTED = ['merged', 'checks_failed', 'review_blocked', 'guard_blocked', 'conflict'];

function filled(now = NOW): DatabaseSync {
  const db = openDb(':memory:');
  addSampleProjects(db, now);
  addSampleBoard(db, now);
  return db;
}

interface Task {
  id: string; project_id: string; title: string; stage: string; kind: string; priority: string; size: string | null; risk: string | null; files: string; checks: string;
  attempts_count: number; merged_at: number | null; priority_reason_code: string | null; priority_reason_tech: string | null; priority_reason_plain: string | null;
  assignee_person_id: string | null; assign_reason_code: string | null; assign_reason_tech: string | null; assign_reason_plain: string | null;
}
const tasksOf = (db: DatabaseSync, project?: string) => all<Task>(db, 'SELECT * FROM tasks WHERE (? IS NULL OR project_id=?) ORDER BY project_id, seq', project ?? null, project ?? null);
const tables = (db: DatabaseSync) => all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((t) => t.name);
const counts = (db: DatabaseSync) => Object.fromEntries(tables(db).map((t) => [t, one<{ n: number }>(db, `SELECT count(*) AS n FROM "${t}"`).n]));

test('each project that is not live has a task in every stage, ready ones of all four priorities and some that depend on another', () => {
  const db = filled();
  for (const project of STATIC) {
    const tasks = tasksOf(db, project);
    assert.deepEqual([...new Set(tasks.map((t) => t.stage))].sort(), [...STAGES].sort(), project);
    const ready = tasks.filter((t) => t.stage === 'ready');
    assert.deepEqual([...new Set(ready.map((t) => t.priority))].sort(), ['critical', 'high', 'low', 'medium'], project);
    assert.ok(one<{ n: number }>(db, 'SELECT count(*) AS n FROM task_deps d JOIN tasks t ON t.id=d.task_id WHERE t.project_id=?', project).n > 0, project);
    const held = all<{ cause_code: string }>(db, `SELECT ph.cause_code FROM phases ph JOIN tasks t ON t.id=ph.task_id WHERE t.project_id=? AND t.stage='held' AND ph.ended_at IS NULL`, project).map((p) => p.cause_code);
    assert.ok(held.includes('held') && held.includes('held_stopped'), `${project}: ${held}`);
  }
});

test('the live project has only merged and dropped history', () => {
  const db = filled();
  assert.equal(readSampleMarker(db)!.live, LIVE);
  assert.deepEqual([...new Set(tasksOf(db, LIVE).map((t) => t.stage))].sort(), ['dropped', 'merged']);
  assert.equal(all(db, 'SELECT 1 FROM phases WHERE project_id=? AND ended_at IS NULL', LIVE).length, 0);
});

test('tasks were merged today and on five earlier days', () => {
  const db = filled();
  for (const project of [...STATIC, LIVE]) {
    const days = new Set(tasksOf(db, project).filter((t) => t.stage === 'merged').map((t) => Math.floor((NOW - t.merged_at!) / DAY)));
    assert.deepEqual([...days].sort(), [0, 1, 2, 3, 4, 5], project);
  }
});

test('each task has its kind, size, risk, files, checks, priority reason and a person of its project with the reason why', () => {
  const db = filled();
  const tasks = tasksOf(db);
  assert.ok(tasks.length > 30);
  for (const t of tasks) {
    assert.ok(t.kind && t.size && t.risk, t.id);
    assert.ok((JSON.parse(t.files) as string[]).length > 0, t.id);
    if (t.stage !== 'triage') assert.ok((JSON.parse(t.checks) as unknown[]).length > 0, t.id);
    for (const [code, tech, plain] of [[t.priority_reason_code, t.priority_reason_tech, t.priority_reason_plain], [t.assign_reason_code, t.assign_reason_tech, t.assign_reason_plain]]) {
      assert.ok(isWordCode(code!) && tech && plain, `${t.id}: ${code}`);
    }
    assert.equal(one<{ project_id: string }>(db, 'SELECT project_id FROM people WHERE id=?', t.assignee_person_id!).project_id, t.project_id);
  }
});

test('attempts end in every outcome the data allows, counted as the engine counts them, with the words module\'s failure texts', () => {
  const db = filled();
  const ended = all<{ task_id: string; n: number; outcome: string; counted: number; fail_code: string | null; fail_tech: string | null; fail_plain: string | null }>(db,
    'SELECT * FROM attempts WHERE ended_at IS NOT NULL');
  assert.deepEqual([...new Set(ended.map((a) => a.outcome))].sort(), [...OUTCOMES].sort());
  for (const a of ended) {
    const where = `${a.task_id} attempt ${a.n}: ${a.outcome}`;
    assert.equal(a.counted, COUNTED.includes(a.outcome) ? 1 : 0, where);
    if (a.outcome === 'merged') continue;
    assert.ok(isWordCode(a.fail_code!) && a.fail_tech, where);
    // The plain words of these need more than the attempt's number: the computer's name, or the time a limit lifts.
    if (!['lost', 'limit'].includes(a.fail_code!)) assert.equal(a.fail_plain, words(a.fail_code!, { n: a.n, ...(a.fail_code === 'guard_blocked' ? { rule: 'protected_path' } : {}) }).plain, where);
    else assert.ok(a.fail_plain, where);
  }
  for (const t of tasksOf(db)) {
    // The task's own count is of the tries that failed; the one that merged is not one of them.
    assert.equal(t.attempts_count, ended.filter((a) => a.task_id === t.id && a.counted && a.outcome !== 'merged').length, t.id);
  }
});

test('phases agree with each task\'s stage, a task has at most one open, and no wait lacks its cause', () => {
  const db = filled();
  const phases = all<{ task_id: string; phase: string; ended_at: number | null; cause_code: string | null; cause_tech: string | null; cause_plain: string | null }>(db, 'SELECT * FROM phases');
  for (const t of tasksOf(db)) {
    const open = phases.filter((p) => p.task_id === t.id && p.ended_at === null);
    assert.equal(open.length, OPEN[t.stage].length ? 1 : 0, `${t.id} ${t.stage}: ${open.map((p) => p.phase)}`);
    if (open.length) assert.ok(OPEN[t.stage].includes(open[0].phase), `${t.id} ${t.stage}: ${open[0].phase}`);
  }
  const waits = phases.filter((p) => p.phase.startsWith('waiting_'));
  assert.deepEqual([...new Set(waits.map((p) => p.phase))].sort(), [...WAITS].sort());
  for (const p of waits) assert.ok(p.cause_code && isWordCode(p.cause_code) && p.cause_tech && p.cause_plain, `${p.task_id} ${p.phase}`);
});

test('every recorded text has both wordings, and no plain one holds an id, a path or a model name', () => {
  const db = filled();
  const columns: [table: string, name: string][] = [['tasks', 'priority_reason'], ['tasks', 'assign_reason'], ['attempts', 'fail'], ['phases', 'cause'], ['events', 'text'], ['questions', 'body'], ['loops', 'state_reason']];
  const bad = /\b[A-Z]{2}\d?-\d+\b|[0-9a-f]{8}-[0-9a-f]{4}|sample-|\b\w+\/[\w./-]+|\w\.(ts|md|json)\b|claude|opus|sonnet|haiku|fable|gpt|gemini/i;
  for (const [table, name] of columns) {
    const rows = all<{ tech: string | null; plain: string | null }>(db, `SELECT ${name}_tech AS tech, ${name}_plain AS plain FROM ${table} WHERE ${name}_code IS NOT NULL OR ${name}_tech IS NOT NULL OR ${name}_plain IS NOT NULL`);
    assert.ok(rows.length > 0, `${table}.${name}`);
    for (const r of rows) {
      assert.ok(r.tech && r.plain, `${table}.${name}: ${r.tech} / ${r.plain}`);
      assert.doesNotMatch(r.plain, bad, `${table}.${name}`);
    }
  }
  for (const t of tasksOf(db)) assert.doesNotMatch(t.title, bad);
});

test('every time is counted back from the given now, not from the clock', () => {
  const columns: [string, string][] = [['tasks', 'created_at'], ['tasks', 'updated_at'], ['tasks', 'stage_since'], ['tasks', 'merged_at'], ['attempts', 'started_at'],
    ['attempts', 'ended_at'], ['phases', 'started_at'], ['phases', 'ended_at'], ['events', 'at'], ['questions', 'created_at']];
  const times = (db: DatabaseSync, from: number) => columns.map(([table, column]) =>
    all<{ at: number }>(db, `SELECT ${column} AS at FROM ${table} WHERE ${column} IS NOT NULL ORDER BY at`).map((r) => r.at - from));
  const first = times(filled(), NOW);
  for (const [i, list] of first.entries()) {
    assert.ok(list.length > 0, columns[i].join('.'));
    assert.ok(list[0] >= -7 * DAY && list.at(-1)! <= 0, `${columns[i].join('.')}: ${list[0]} to ${list.at(-1)}`);
  }
  const later = NOW + 400 * DAY;
  assert.deepEqual(times(filled(later), later), first);
});

/** The signed-in owner of a server whose engine reads the test's clock. */
async function served(t: TestContext) {
  const s = setup({ app: { now: () => NOW } });
  t.after(s.close);
  await s.login();
  addSampleProjects(s.db, NOW);
  addSampleBoard(s.db, NOW);
  const get = async (path: string) => {
    const r = await s.call('GET', path);
    assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.json)}`);
    return r.json;
  };
  return { s, get };
}

test('Now shows cards in all five columns and merges of today, with no more engineers at work than there are', async (t) => {
  const { get } = await served(t);
  const since = new Date(NOW).setHours(0, 0, 0, 0);
  const now = await get(`/api/now?since=${since}`);
  for (const column of boardColumns(now.cards, since)) assert.ok(column.cards.length > 0, `${column.name} is empty`);
  assert.ok(now.figures.mergedToday > 0);
  assert.ok(now.figures.atWork > 0 && now.figures.atWork <= now.figures.engineers, `${now.figures.atWork} of ${now.figures.engineers}`);
  assert.equal(now.figures.tests.count, 1);
  assert.equal(now.figures.slot.count, 1);
  assert.equal(now.stopped.length, 2);
  assert.ok(now.moves.length > 0);
});

test('Needs you, every card\'s detail and Insights answer from the sample work', async (t) => {
  const { s, get } = await served(t);
  assert.equal((await get('/api/questions')).questions.length, 3);
  for (const task of tasksOf(s.db)) assert.equal((await get(`/api/tasks/${task.id}`)).id, task.id);
  const insights = await get('/api/insights');
  assert.ok(insights.data.merged.total > 0 && insights.data.failures.projects.length > 0);
});

test('no job is left for a computer to take and there is nothing to undo', () => {
  const db = filled();
  assert.equal(counts(db).jobs, 0);
  assert.equal(counts(db).changes, 0);
  assert.deepEqual(all(db, 'PRAGMA foreign_key_check'), []);
});

test('it says what it added, and adds nothing a second time or without the sample projects', () => {
  const db = openDb(':memory:');
  assert.deepEqual(addSampleBoard(db, NOW), { added: false, tasks: 0, attempts: 0 });
  addSampleProjects(db, NOW);
  assert.deepEqual(addSampleBoard(db, NOW), { added: true, tasks: counts(db).tasks, attempts: counts(db).attempts });
  const before = counts(db);
  assert.deepEqual(addSampleBoard(db, NOW), { added: false, tasks: 0, attempts: 0 });
  assert.deepEqual(counts(db), before);
});

test('a fill that fails part way writes nothing', () => {
  const db = openDb(':memory:');
  addSampleProjects(db, NOW);
  const before = counts(db);
  db.exec("CREATE TRIGGER stop_fill BEFORE INSERT ON questions BEGIN SELECT RAISE(ABORT, 'stop'); END");
  assert.throws(() => addSampleBoard(db, NOW), /stop/);
  assert.deepEqual(counts(db), before);
});

test('removing the sample data leaves every table with as many rows as before the fill', () => {
  const db = openDb(':memory:');
  seedPresets(db); // the built-in teams are not sample data: the server puts them in when it starts
  const { machine_id } = joinMachine(db);
  seedProject(db, machine_id);
  // A lesson of no project is told to every build, so the replayed histories would count as uses of it.
  db.exec("INSERT INTO lessons (id, text, source, used) VALUES ('mine', 'Keep changes small', 'learned', 2)");
  const before = counts(db);
  addSampleProjects(db, NOW);
  addSampleBoard(db, NOW);
  assert.ok(counts(db).attempts > before.attempts);
  assert.equal(one<{ used: number }>(db, "SELECT used FROM lessons WHERE id='mine'").used, 2);
  assert.equal(removeSampleData(db), true);
  assert.deepEqual(counts(db), before);
});
