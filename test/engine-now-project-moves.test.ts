// GET /api/now?project=...: the team's moves of one project hold all of its events, those of a task and those
// without one (red line, bisect, batch), and none of another project's.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { NowAnswer } from '../shared/now.ts';
import { T0, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const NOW = T0 + 60 * 60_000;
const DAY = T0 - 10 * 60 * 60_000;

async function world(t: { after: (f: () => void) => void }) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id); // p1 'Notch', key N, task N-1
  s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at) VALUES ('p2','O','Other',?,'development',?)").run(m.machine_id, T0);
  s.db.prepare("INSERT INTO loops (project_id, state, max_attempts, engineers_max) VALUES ('p2','running',3,2)").run();
  s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, body, stage, stage_since, priority, kind, checks, files, created_at, updated_at) VALUES ('O-1','p2',1,'Task O-1','','ready',?,'medium','feature',?,'[]',?,?)")
    .run(T0, JSON.stringify([{ cmd: 'true', expect: 'exit0' }]), T0, T0);
  const ev = (id: string, at: number, project: string, task: string | null, plain: string) =>
    s.db.prepare("INSERT INTO events (id, at, project_id, task_id, actor_kind, kind, text_code, text_tech, text_plain) VALUES (?,?,?,?,'system','moved','x','tech '||?,?)").run(id, at, project, task, id, plain);
  ev('e1', T0 + 1, 'p1', 'N-1', 'Task one.'); ev('e2', T0 + 2, 'p1', null, 'Notch main line is red.');
  ev('e3', T0 + 3, 'p2', 'O-1', 'Task two.'); ev('e4', T0 + 4, 'p2', null, 'Other main line is red.');
  const moves = async (query = '') => {
    const r = await s.call('GET', `/api/now?since=${DAY}${query}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return (r.json as NowAnswer).moves.map((x) => x.text.tech).sort();
  };
  const plains = async (query = '') => ((await s.call('GET', `/api/now?since=${DAY}${query}`)).json as NowAnswer).moves.map((x) => x.text.plain);
  return { moves, plains, ev };
}

test('a chosen project shows its task-less events as well as its task events, and none of another project', async (t) => {
  const w = await world(t);
  const p1 = ['N-1: tech e1', 'tech e2'];
  assert.deepEqual(await w.moves('&project=p1'), p1);
  assert.deepEqual(await w.moves('&project=N'), p1);
  const p2 = ['O-1: tech e3', 'tech e4'];
  assert.deepEqual(await w.moves('&project=p2'), p2);
  assert.deepEqual(await w.moves('&project=O'), p2);
});

test('with no project all four moves are there', async (t) => {
  const w = await world(t);
  assert.deepEqual(await w.moves(), ['N-1: tech e1', 'N: tech e2', 'O-1: tech e3', 'O: tech e4']);
});

test('with no project a task-less move names its project unless its words already do', async (t) => {
  const w = await world(t);
  w.ev('e5', T0 + 5, 'p1', null, 'One more engineer may work now: 2 of 3.');
  const all = await w.plains();
  assert.ok(all.includes('Notch: One more engineer may work now: 2 of 3.'), JSON.stringify(all));
  assert.ok(all.includes('Notch main line is red.'), JSON.stringify(all));
  const one = await w.plains('&project=p1');
  assert.ok(one.includes('One more engineer may work now: 2 of 3.'), JSON.stringify(one));
});
