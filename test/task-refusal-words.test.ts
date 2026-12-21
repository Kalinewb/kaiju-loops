// The refusals of the task detail and "Assigned to" routes, through the real routes: each has a status, a code, a
// technical and a plain wording, and a refused assign changes nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ASSIGN_REFUSAL_CODES, words } from '../shared/words.ts';
import { joinMachine, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

async function server(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { engineersMax: 5 });
  s.db.prepare("INSERT INTO people (id, project_id, template, name) VALUES ('pe1','p1','engineer','Ada')").run();
  s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at) VALUES ('p2','O','Other',?,'development',0)").run(m.machine_id);
  s.db.prepare("INSERT INTO people (id, project_id, template, name) VALUES ('px','p2','engineer','Xi')").run();
  const state = () => JSON.stringify([
    s.db.prepare('SELECT id, assign_mode, assignee_person_id, assignee_owner, stage FROM tasks ORDER BY id').all(),
    one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM changes').n,
  ]);
  return { ...s, state };
}

type Code = (typeof ASSIGN_REFUSAL_CODES)[number];
const covered: Code[] = [];

async function refused(s: Awaited<ReturnType<typeof server>>, r: { status: number; json: any }, status: number, code: Code, before: string) {
  const w = words(code);
  assert.equal(r.status, status);
  assert.equal(r.json.code, code);
  assert.equal(r.json.tech, w.tech);
  assert.equal(r.json.error, w.plain);
  assert.doesNotMatch(w.plain, /[A-Za-z]\/[A-Za-z]/);
  assert.equal(s.state(), before);
  covered.push(code);
}

test('refusal_task_gone: an unknown task, in the detail and in an assign', async (t) => {
  const s = await server(t);
  const before = s.state();
  await refused(s, await s.call('GET', '/api/tasks/nope'), 404, 'refusal_task_gone', before);
  await refused(s, await s.call('POST', '/api/tasks/nope/assign', { to: 'owner' }), 404, 'refusal_task_gone', before);
});

test('assign_task_ended: a finished or a dropped task', async (t) => {
  const s = await server(t);
  for (const stage of ['merged', 'dropped']) {
    s.db.prepare('UPDATE tasks SET stage=? WHERE id=?').run(stage, 'N-1');
    const before = s.state();
    await refused(s, await s.call('POST', '/api/tasks/N-1/assign', { to: 'owner' }), 409, 'assign_task_ended', before);
  }
});

test('assign_person_elsewhere: a person of another project', async (t) => {
  const s = await server(t);
  const before = s.state();
  await refused(s, await s.call('POST', '/api/tasks/N-1/assign', { to: 'px' }), 409, 'assign_person_elsewhere', before);
});

test('assign_no_choice: an empty or missing "to"', async (t) => {
  const s = await server(t);
  const before = s.state();
  await refused(s, await s.call('POST', '/api/tasks/N-1/assign', { to: '  ' }), 400, 'assign_no_choice', before);
  await refused(s, await s.call('POST', '/api/tasks/N-1/assign', {}), 400, 'assign_no_choice', before);
});

test('ASSIGN_REFUSAL_CODES lists exactly the four, each tested above', () => {
  assert.deepEqual([...ASSIGN_REFUSAL_CODES].sort(), ['assign_no_choice', 'assign_person_elsewhere', 'assign_task_ended', 'refusal_task_gone']);
  assert.deepEqual([...new Set(covered)].sort(), [...ASSIGN_REFUSAL_CODES].sort());
});
