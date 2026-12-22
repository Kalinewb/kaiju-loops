// GET /api/ask?project=: the Ask box of a project-scoped Now answers about that project only. Reads only.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AskAnswer } from '../shared/ask.ts';
import { words } from '../shared/words.ts';
import { T0, addTask, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const MIN = 60_000;
const NOW = T0 + 60 * MIN;
const DAY = T0 - 10 * 60 * MIN;

/** Two projects with running loops and no tasks: p1 'Notch' and p2 'Mill'. */
async function server(t: { after: (f: () => void) => void }) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  const machine = joinMachine(s.db).machine_id;
  seedProject(s.db, machine);
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO projects (id, key, name, repo_url, machine_id, stage, created_at, setup_state) VALUES ('p2','M','Mill',NULL,?,'development',?,'ready')").run(machine, T0);
  s.db.prepare("INSERT INTO loops (project_id, state, max_attempts, engineers_max) VALUES ('p2','running',3,2)").run();
  let n = 0;
  const task = (id: string, project: 'p1' | 'p2', stage = 'ready') => {
    n++; addTask(s.db, id, n, { stage });
    s.db.prepare('UPDATE tasks SET project_id=?, merged_at=? WHERE id=?').run(project, stage === 'merged' ? NOW - MIN : null, id);
  };
  const failed = (taskId: string, k: number) =>
    s.db.prepare("INSERT INTO attempts (id, task_id, n, started_at, ended_at, outcome, counted, fail_code) VALUES (?,?,?,?,?,'checks_failed',1,'checks_failed')")
      .run(`${taskId}-a${k}`, taskId, k, NOW - 10 * MIN, NOW - 5 * MIN);
  const ask = async (q: string, project?: string): Promise<AskAnswer> => {
    const r = await s.call('GET', `/api/ask?q=${q}&since=${DAY}${project === undefined ? '' : `&project=${project}`}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };
  return { ...s, task, failed, ask };
}

/** A ready task, a task merged today and a failed try today in each project; p2 has one more of each, so the counts differ. */
async function seeded(t: { after: (f: () => void) => void }) {
  const s = await server(t);
  s.task('N-1', 'p1'); s.task('N-2', 'p1', 'merged'); s.failed('N-1', 1);
  s.task('M-1', 'p2'); s.task('M-2', 'p2'); s.task('M-3', 'p2', 'merged'); s.task('M-4', 'p2', 'merged'); s.failed('M-1', 1); s.failed('M-1', 2);
  return s;
}

const listed = (a: AskAnswer) => a.groups.flatMap((g) => g.tasks.map((x) => x.id)).sort();
const count = (a: AskAnswer) => a.groups.reduce((n, g) => n + g.count, 0);

test('waiting: a project lists and counts only its own tasks, named by id or key', async (t) => {
  const s = await seeded(t);
  for (const named of ['p1', 'N']) {
    const a = await s.ask('waiting', named);
    assert.deepEqual(listed(a), ['N-1']);
    assert.equal(count(a), 1);
    assert.equal(a.lead.plain, '1 task is waiting.');
  }
  assert.deepEqual(listed(await s.ask('waiting', 'p2')), ['M-1', 'M-2']);
});

test('waiting: the tasks the owner keeps are only the chosen project\'s', async (t) => {
  const s = await seeded(t);
  s.db.prepare("UPDATE tasks SET assignee_owner=1 WHERE id IN ('N-1','M-1')").run();
  const a = await s.ask('waiting', 'p1');
  assert.deepEqual(a.groups.map((g) => [g.count, g.tasks.map((x) => x.id)]), [[1, ['N-1']]]);
});

test('merged: a project has only its own group', async (t) => {
  const s = await seeded(t);
  const a = await s.ask('merged', 'p1');
  assert.deepEqual(a.groups.map((g) => [g.projectName, g.count, g.tasks.map((x) => x.id)]), [['Notch', 1, ['N-2']]]);
  assert.equal(a.lead.plain, '1 task was merged today.');
});

test('failed: a project counts only its own tries', async (t) => {
  const s = await seeded(t);
  const a = await s.ask('failed', 'p1');
  assert.deepEqual([count(a), listed(a)], [1, ['N-1']]);
  assert.equal(a.lead.plain, '1 try failed on 1 task today. It has not merged since.');
});

test('with no project, an empty one or "all", all three still cover both projects', async (t) => {
  const s = await seeded(t);
  for (const named of [undefined, '', 'all']) {
    const waiting = await s.ask('waiting', named);
    assert.deepEqual([count(waiting), listed(waiting)], [3, ['M-1', 'M-2', 'N-1']]);
    const merged = await s.ask('merged', named);
    assert.deepEqual([count(merged), listed(merged)], [3, ['M-3', 'M-4', 'N-2']]);
    const failed = await s.ask('failed', named);
    assert.deepEqual([count(failed), listed(failed)], [3, ['M-1', 'N-1']]);
  }
});

test('the reason why nobody is at work follows the chosen project', async (t) => {
  const s = await server(t);
  s.db.prepare("UPDATE loops SET state='stopped' WHERE project_id='p1'").run();
  const lead = async (project?: string) => (await s.ask('waiting', project)).lead;
  const idle = (code: 'idle_no_loop' | 'idle_nothing_ready') => ({ tech: `nothing waiting · ${words(code).tech}`, plain: `Nothing is waiting. ${words(code).plain}` });
  assert.deepEqual(await lead('p1'), idle('idle_no_loop'));
  assert.deepEqual(await lead('p2'), idle('idle_nothing_ready'));
  assert.deepEqual(await lead(), idle('idle_nothing_ready'));
  // Work and waiting tasks of the other project say nothing about this one.
  s.task('M-1', 'p2', 'building'); s.task('M-2', 'p2');
  assert.deepEqual(await lead('p1'), idle('idle_no_loop'));
});

test('an unknown project is refused with 404 for every question', async (t) => {
  const s = await seeded(t);
  for (const q of ['waiting', 'merged', 'failed']) {
    const r = await s.call('GET', `/api/ask?q=${q}&since=${DAY}&project=nope`);
    assert.equal(r.status, 404, q);
    assert.equal(r.json.error, words('refusal_project_gone').plain);
  }
});
