// GET /api/now?project=<id or key>: the cards, red lines, stopped tasks, moves and task figures of one project only;
// no project, '' and 'all' answer as before; an unknown project is refused 404 with the Plan route's code.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import type { NowAnswer } from '../shared/now.ts';
import { T0, addTask, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const MIN = 60_000;
const NOW = T0 + 60 * MIN;
const DAY = T0 - 10 * 60 * MIN;

/** A second project, 'p2' (key 'O'), with tasks of its own. */
function addTask2(db: DatabaseSync, id: string, seq: number, stage: string) {
  db.prepare("INSERT INTO tasks (id, project_id, seq, title, body, stage, stage_since, priority, kind, checks, files, created_at, updated_at) VALUES (?,'p2',?,?,'',?,?,'medium','feature',?,'[]',?,?)")
    .run(id, seq, `Task ${id}`, stage, T0, JSON.stringify([{ cmd: 'true', expect: 'exit0' }]), T0, T0);
}
function stop(db: DatabaseSync, id: string, project: string) {
  db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_tech, cause_plain, started_at) VALUES (?,?,?,'held','held_stopped','stopped by the owner','You stopped this.',?)").run(`ph-${id}`, id, project, T0);
}
const event = (db: DatabaseSync, id: string, project: string, task: string) =>
  db.prepare("INSERT INTO events (id, at, project_id, task_id, actor_kind, kind, text_code, text_tech, text_plain) VALUES (?,?,?,?,'system','moved','x','tech','Plain.')").run(id, T0 + 1, project, task);

async function world(t: { after: (f: () => void) => void }) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=4').run();
  seedProject(s.db, m.machine_id); // p1 'Notch', key N, task N-1 ready
  s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at) VALUES ('p2','O','Other',?,'development',?)").run(m.machine_id, T0);
  s.db.prepare("INSERT INTO loops (project_id, state, max_attempts, engineers_max) VALUES ('p2','running',3,2)").run();
  addTask(s.db, 'N-2', 2, { stage: 'merged' }); s.db.prepare("UPDATE tasks SET merged_at=? WHERE id='N-2'").run(T0);
  addTask(s.db, 'N-3', 3, { stage: 'held' }); stop(s.db, 'N-3', 'p1');
  addTask2(s.db, 'O-1', 1, 'ready'); addTask2(s.db, 'O-2', 2, 'merged'); s.db.prepare("UPDATE tasks SET merged_at=? WHERE id='O-2'").run(T0);
  addTask2(s.db, 'O-3', 3, 'held'); stop(s.db, 'O-3', 'p2');
  s.db.prepare('UPDATE projects SET red_since=?, red_code=NULL WHERE id IN (?,?)').run(T0, 'p1', 'p2');
  event(s.db, 'e1', 'p1', 'N-1'); event(s.db, 'e2', 'p2', 'O-1');
  const now = async (query = ''): Promise<NowAnswer> => {
    const r = await s.call('GET', `/api/now?since=${DAY}${query}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };
  return { ...s, now };
}

test('the answer for one project holds only its cards, red line, stopped tasks and moves', async (t) => {
  const w = await world(t);
  for (const [named, mine, other, name, otherName] of [['p1', 'N', 'O', 'Notch', 'Other'], ['O', 'O', 'N', 'Other', 'Notch']]) {
    const a = await w.now(`&project=${named}`);
    assert.deepEqual(a.cards.map((c) => c.id).sort(), [`${mine}-1`, `${mine}-2`], named);
    assert.ok(a.cards.every((c) => c.projectName === name));
    assert.deepEqual(a.red.map((r) => r.projectName), [name]);
    assert.ok(!JSON.stringify(a.red).includes(otherName));
    assert.deepEqual(a.stopped!.map((x) => x.id), [`${mine}-3`]);
    assert.equal(a.moves.length, 1);
    assert.match(a.moves[0].text.tech, new RegExp(`^${mine}-1:`));
    assert.ok(!JSON.stringify(a).includes(`${other}-1`), 'nothing of the other project');
    assert.equal(a.projects, 2, 'the count stays that of all projects');
  }
});

test('the figures count only the tasks of the project', async (t) => {
  const w = await world(t);
  w.db.prepare("UPDATE tasks SET stage='building' WHERE id='O-1'").run();
  const all = await w.now(), one = await w.now('&project=p1'), two = await w.now('&project=p2');
  assert.equal(all.figures.mergedToday, 2);
  assert.equal(one.figures.mergedToday, 1);
  assert.equal(two.figures.mergedToday, 1);
  assert.equal(one.figures.atWork, 0);
  assert.equal(two.figures.atWork, 1);
  assert.equal(all.figures.atWork, 1);
});

test("'all', an empty project and none answer the same", async (t) => {
  const w = await world(t);
  const none = await w.now();
  assert.equal(none.cards.length, 4);
  assert.deepEqual(await w.now('&project=all'), none);
  assert.deepEqual(await w.now('&project='), none);
});

test('an unknown project is refused 404 with the code the Plan route uses', async (t) => {
  const w = await world(t);
  const r = await w.call('GET', `/api/now?since=${DAY}&project=nope`);
  const plan = await w.call('GET', '/api/plan?project=nope');
  assert.equal(r.status, 404);
  assert.equal(plan.status, 404);
  assert.deepEqual(r.json, plan.json);
});
