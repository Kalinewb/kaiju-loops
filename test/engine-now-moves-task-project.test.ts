// GET /api/now: with all projects shown and more than one project, the plain words of a task's move name its project.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { NowAnswer } from '../shared/now.ts';
import { T0, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const NOW = T0 + 60 * 60_000;
const DAY = T0 - 10 * 60 * 60_000;

async function world(t: { after: (f: () => void) => void }, { two = true } = {}) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id); // p1 'Notch', key N, task N-1 'Task N-1'
  const ev = (id: string, at: number, project: string, task: string | null, plain: string) =>
    s.db.prepare("INSERT INTO events (id, at, project_id, task_id, actor_kind, kind, text_code, text_tech, text_plain) VALUES (?,?,?,?,'system','moved','x','tech '||?,?)").run(id, at, project, task, id, plain);
  ev('e1', T0 + 1, 'p1', 'N-1', 'Task one.');
  if (two) {
    s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at) VALUES ('p2','O','Other',?,'development',?)").run(m.machine_id, T0);
    s.db.prepare("INSERT INTO loops (project_id, state, max_attempts, engineers_max) VALUES ('p2','running',3,2)").run();
    s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, body, stage, stage_since, priority, kind, checks, files, created_at, updated_at) VALUES ('O-1','p2',1,'Task O-1','','ready',?,'medium','feature',?,'[]',?,?)")
      .run(T0, JSON.stringify([{ cmd: 'true', expect: 'exit0' }]), T0, T0);
    ev('e2', T0 + 2, 'p2', 'O-1', 'Task two.');
  }
  /** The moves, oldest first. */
  const moves = async (query = '') => {
    const r = await s.call('GET', `/api/now?since=${DAY}${query}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return (r.json as NowAnswer).moves.map((x) => x.text).reverse();
  };
  const plains = async (query = '') => (await moves(query)).map((x) => x.plain);
  return { db: s.db, moves, plains, ev };
}

test('with two projects and none chosen, each task move starts with its own project; the technical text stays', async (t) => {
  const w = await world(t);
  assert.deepEqual(await w.moves(), [
    { tech: 'N-1: tech e1', plain: 'Notch · Task N-1: Task one.' },
    { tech: 'O-1: tech e2', plain: 'Other · Task O-1: Task two.' },
  ]);
});

test('a chosen project leaves the name out', async (t) => {
  const w = await world(t);
  assert.deepEqual(await w.plains('&project=p1'), ['Task N-1: Task one.']);
  assert.deepEqual(await w.plains('&project=N'), ['Task N-1: Task one.']);
});

test('project=all reads the same as no project', async (t) => {
  const w = await world(t);
  assert.deepEqual(await w.moves('&project=all'), await w.moves());
});

test('with one project there is no project name', async (t) => {
  const w = await world(t, { two: false });
  assert.deepEqual(await w.plains(), ['Task N-1: Task one.']);
});

test('a title or a text that already holds the name, in any case, does not get it twice', async (t) => {
  const w = await world(t);
  w.db.prepare("UPDATE tasks SET title='Polish the NOTCH' WHERE id='N-1'").run();
  w.ev('e3', T0 + 3, 'p2', 'O-1', 'Waiting on other work.');
  assert.deepEqual(await w.plains(), ['Polish the NOTCH: Task one.', 'Other · Task O-1: Task two.', 'Task O-1: Waiting on other work.']);
});

test('a move without a task reads as before', async (t) => {
  const w = await world(t);
  w.ev('e3', T0 + 3, 'p1', null, 'One more engineer may work now.');
  w.ev('e4', T0 + 4, 'p2', null, 'Other main line is red.');
  assert.deepEqual((await w.moves()).slice(2), [
    { tech: 'N: tech e3', plain: 'Notch: One more engineer may work now.' },
    { tech: 'O: tech e4', plain: 'Other main line is red.' },
  ]);
});
