// GET /api/ask?q=merged and q=failed: what merged today and what failed today. Reads only.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import type { AskAnswer } from '../shared/ask.ts';
import type { NowAnswer } from '../shared/now.ts';
import { T0, addTask, all, joinMachine, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const MIN = 60_000;
const NOW = T0 + 60 * MIN;
const DAY = T0 - 10 * 60 * MIN;

async function server(t: { after: (f: () => void) => void }) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  seedProject(s.db, joinMachine(s.db).machine_id);
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  let n = 0;
  const task = (id: string, o: { stage?: string; mergedAt?: number | null; project?: string; title?: string } = {}) => {
    n++; addTask(s.db, id, n, { stage: o.stage ?? 'building', title: o.title });
    if (o.project) s.db.prepare('UPDATE tasks SET project_id=? WHERE id=?').run(o.project, id);
    if (o.mergedAt !== undefined) s.db.prepare('UPDATE tasks SET stage=?, merged_at=? WHERE id=?').run('merged', o.mergedAt, id);
  };
  const attempt = (taskId: string, k: number, end: number | null, outcome: string, o: { counted?: number; code?: string | null } = {}) =>
    s.db.prepare('INSERT INTO attempts (id, task_id, n, started_at, ended_at, outcome, counted, fail_code) VALUES (?,?,?,?,?,?,?,?)')
      .run(`${taskId}-a${k}`, taskId, k, (end ?? NOW) - MIN, end, outcome, o.counted ?? 1, o.code ?? null);
  const ask = async (q: string): Promise<AskAnswer> => {
    const r = await s.call('GET', `/api/ask?q=${q}&since=${DAY}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };
  const board = async (): Promise<NowAnswer> => (await s.call('GET', `/api/now?since=${DAY}`)).json;
  const second = () => s.db.prepare("INSERT INTO projects (id, key, name, repo_url, machine_id, stage, created_at, setup_state) VALUES ('p2','b','Mill',NULL,(SELECT machine_id FROM projects WHERE id='p1'),'development',?,'ready')").run(T0);
  return { ...s, task, attempt, ask, board, second };
}

test('merged: the same tasks and number as the board column, newest first, one group per project, at the start of the day', async (t) => {
  const s = await server(t); s.second();
  s.task('N-1', { mergedAt: DAY }); // exactly at the start: counts
  s.task('N-2', { mergedAt: DAY - 1 }); // a moment before: does not
  s.task('N-3', { mergedAt: DAY + 5 * MIN });
  s.task('N-4', { mergedAt: DAY + 9 * MIN, project: 'p2' });
  s.task('N-5', { stage: 'review' });
  const a = await s.ask('merged');
  const board = await s.board();
  assert.equal(a.q, 'merged');
  assert.equal(board.figures.mergedToday, 3);
  assert.equal(a.groups.reduce((n, g) => n + g.count, 0), board.figures.mergedToday);
  assert.deepEqual(a.groups.map((g) => [g.projectName, g.tasks.map((x) => x.id)]), [[a.groups[0].projectName, ['N-3', 'N-1']], ['Mill', ['N-4']]]);
  assert.deepEqual(a.groups.map((g) => g.count), [2, 1]);
  assert.equal(a.lead.plain, '3 tasks were merged today.');
  assert.equal(a.lead.tech, '3 merged today');
  assert.ok(a.groups.every((g) => g.text.plain && g.text.tech));
});

test('merged: two projects of the same name are two groups, each with its own count and list', async (t) => {
  const s = await server(t); s.second();
  s.db.prepare("UPDATE projects SET name='Twin'").run();
  s.task('N-1', { mergedAt: DAY + 1 * MIN });
  s.task('N-2', { mergedAt: DAY + 2 * MIN, project: 'p2' });
  s.task('N-3', { mergedAt: DAY + 3 * MIN });
  const a = await s.ask('merged');
  assert.deepEqual(a.groups.map((g) => [g.projectName, g.count, g.taskCount, g.tasks.map((x) => x.id)]), [['Twin', 2, 2, ['N-3', 'N-1']], ['Twin', 1, 1, ['N-2']]]);
  assert.deepEqual(a.groups[1].tasks, [{ id: 'N-2', title: a.groups[1].tasks[0].title, projectName: 'Twin', at: DAY + 2 * MIN }], 'a task has the agreed fields and no others');
  assert.equal(a.lead.plain, '3 tasks were merged today.');
});

test('merged: more than 20 tasks lists 20 and counts all', async (t) => {
  const s = await server(t);
  for (let i = 1; i <= 23; i++) s.task(`N-${i}`, { mergedAt: DAY + i * 1000 });
  const a = await s.ask('merged');
  assert.equal(a.groups.length, 1);
  assert.equal(a.groups[0].count, 23); assert.equal(a.groups[0].taskCount, 23); assert.equal(a.groups[0].tasks.length, 20);
  assert.equal(a.groups[0].tasks[0].id, 'N-23');
  assert.equal(a.lead.plain, '23 tasks were merged today.');
});

test('failed: a task that failed twice and then merged is two tries on one task, merged since', async (t) => {
  const s = await server(t);
  s.task('N-1', { mergedAt: NOW - MIN });
  s.attempt('N-1', 1, DAY + 10 * MIN, 'checks_failed', { code: 'checks_failed' });
  s.attempt('N-1', 2, DAY + 20 * MIN, 'checks_failed', { code: 'checks_failed' });
  s.attempt('N-1', 3, DAY + 30 * MIN, 'merged');
  const a = await s.ask('failed');
  assert.equal(a.groups.length, 1);
  const g = a.groups[0];
  assert.deepEqual([g.text.plain, g.text.tech, g.count, g.taskCount], ['Tests', 'checks_failed', 2, 1]);
  assert.equal(g.tasks.length, 1);
  assert.equal(g.tasks[0].mergedSince, true);
  assert.equal(g.tasks[0].at, DAY + 20 * MIN);
  assert.equal(a.lead.plain, '2 tries failed on 1 task today. It has merged since.');
});

test('failed: uncounted attempts, merges, red-line requeues, older tries and unfinished tries are left out', async (t) => {
  const s = await server(t);
  for (const id of ['N-1', 'N-2', 'N-3', 'N-4', 'N-5', 'N-6', 'N-7']) s.task(id);
  s.attempt('N-1', 1, DAY + MIN, 'limit', { counted: 0 });
  s.attempt('N-2', 1, DAY + MIN, 'lost', { counted: 0 });
  s.attempt('N-3', 1, DAY + MIN, 'stopped', { counted: 0 });
  s.attempt('N-4', 1, DAY + MIN, 'requeued_red', { counted: 1 });
  s.attempt('N-5', 1, DAY - MIN, 'checks_failed', { code: 'checks_failed' }); // yesterday
  s.attempt('N-6', 1, null, 'checks_failed', { counted: 1 }); // still running
  s.attempt('N-7', 1, DAY + MIN, 'review_blocked', { code: 'review_blocked' });
  const a = await s.ask('failed');
  assert.deepEqual(a.groups.map((g) => [g.text.plain, g.count, g.tasks.map((x) => x.id)]), [['Review', 1, ['N-7']]]);
  assert.equal(a.lead.plain, '1 try failed on 1 task today. It has not merged since.');
});

test('failed: groups by the recorded code else the outcome, with the short names and the existing fallback; the counts add up to the lead', async (t) => {
  const s = await server(t);
  for (const id of ['N-1', 'N-2', 'N-3', 'N-4']) s.task(id);
  s.task('N-5', { mergedAt: NOW });
  s.attempt('N-1', 1, DAY + 1 * MIN, 'checks_failed', { code: 'checks_failed' });
  s.attempt('N-1', 2, DAY + 4 * MIN, 'checks_failed', { code: 'checks_failed' });
  s.attempt('N-2', 1, DAY + 2 * MIN, 'checks_failed'); // no code: the outcome
  s.attempt('N-3', 1, DAY + 3 * MIN, 'guard_blocked', { code: 'guard_blocked' });
  s.attempt('N-4', 1, DAY + 5 * MIN, 'conflict', { code: 'odd_new_code' });
  s.attempt('N-5', 1, DAY + 6 * MIN, 'review_blocked', { code: 'review_blocked' });
  s.attempt('N-1', 3, DAY + 7 * MIN, 'review_blocked', { code: 'review_blocked' });
  const a = await s.ask('failed');
  assert.deepEqual(a.groups.map((g) => [g.text.plain, g.count, g.taskCount]), [['Tests', 3, 2], ['Review', 2, 2], ['Change rules', 1, 1], ['Something else', 1, 1]]);
  assert.deepEqual(a.groups[0].tasks.map((x) => x.id), ['N-1', 'N-2'], 'newest first, each task once');
  assert.equal(a.groups[3].text.tech, 'odd_new_code');
  assert.equal(a.groups.reduce((n, g) => n + g.count, 0), 7);
  assert.equal(a.lead.plain, '7 tries failed on 5 tasks today. 1 of them has merged since.');
  assert.equal(a.lead.tech, '7 tries failed · 5 tasks · 1 merged since');
  assert.deepEqual(a.groups[1].tasks.map((x) => [x.id, x.mergedSince]), [['N-1', false], ['N-5', true]]);
});

test('failed: more than 20 tasks lists 20 and counts all', async (t) => {
  const s = await server(t);
  for (let i = 1; i <= 22; i++) { s.task(`N-${i}`); s.attempt(`N-${i}`, 1, DAY + i * 1000, 'checks_failed', { code: 'checks_failed' }); }
  const a = await s.ask('failed');
  assert.equal(a.groups[0].count, 22); assert.equal(a.groups[0].taskCount, 22); assert.equal(a.groups[0].tasks.length, 20);
  assert.equal(a.lead.plain, '22 tries failed on 22 tasks today. None of them has merged since.');
});

test('with nothing to list the lead says so, for that question', async (t) => {
  const s = await server(t);
  const m = await s.ask('merged'); const f = await s.ask('failed');
  assert.deepEqual(m.groups, []); assert.deepEqual(f.groups, []);
  assert.equal(m.lead.plain, 'Nothing has been merged today.');
  assert.equal(f.lead.plain, 'Nothing has failed today.');
  assert.ok(m.lead.tech && f.lead.tech);
});

test('asking merged and failed writes nothing and adds no undo line', async (t) => {
  const s = await server(t);
  s.task('N-1', { mergedAt: DAY + MIN }); s.task('N-2'); s.attempt('N-2', 1, DAY + MIN, 'checks_failed');
  const count = () => one<{ n: number }>(s.db, 'SELECT COUNT(*) AS n FROM changes').n;
  const snap = (db: DatabaseSync) => JSON.stringify([all(db, 'SELECT * FROM tasks'), all(db, 'SELECT * FROM attempts'), all(db, 'SELECT * FROM events')]);
  const [lines, before] = [count(), snap(s.db)];
  await s.ask('merged'); await s.ask('failed');
  assert.equal(count(), lines);
  assert.equal(snap(s.db), before);
});
