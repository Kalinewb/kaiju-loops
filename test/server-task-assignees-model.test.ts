// GET /api/tasks/:id: each person in 'Assigned to' is named with the plain word for their model strength.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TaskDetail } from '../shared/task-detail.ts';
import { tierWord } from '../shared/setup-schema.ts';
import { T0, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

test('the plain label names the strength, the technical label is unchanged', async (t) => {
  const s = setup({ app: { now: () => T0 } }); t.after(s.close);
  await s.login();
  seedProject(s.db, joinMachine(s.db).machine_id);
  const add = s.db.prepare('INSERT INTO people (id, project_id, template, name, model_tier) VALUES (?,?,?,?,?)');
  add.run('pe1', 'p1', 'engineer', 'Ada', 'standard');
  add.run('pe2', 'p1', 'engineer', 'Bo', 'strong');
  const d: TaskDetail = (await s.call('GET', '/api/tasks/N-1')).json;
  const label = (id: string) => d.assignees.find((a) => a.value === id)!.label;
  assert.equal(label('pe1').plain, 'Ada · Standard');
  assert.equal(label('pe2').plain, 'Bo · Stronger');
  assert.equal(label('pe1').tech, 'engineer · Ada · standard');
  assert.equal(label('pe2').tech, 'engineer · Bo · strong');
});

test('the lighter tier is named too', async (t) => {
  const s = setup({ app: { now: () => T0 } }); t.after(s.close);
  await s.login();
  seedProject(s.db, joinMachine(s.db).machine_id);
  s.db.prepare('INSERT INTO people (id, project_id, template, name, model_tier) VALUES (?,?,?,?,?)').run('pe3', 'p1', 'engineer', 'Cy', 'small');
  const d: TaskDetail = (await s.call('GET', '/api/tasks/N-1')).json;
  const label = d.assignees.find((a) => a.value === 'pe3')!.label;
  assert.equal(label.plain, `Cy · ${tierWord('small')}`);
  assert.equal(label.plain, 'Cy · Lighter');
  assert.equal(label.tech, 'engineer · Cy · small');
});
