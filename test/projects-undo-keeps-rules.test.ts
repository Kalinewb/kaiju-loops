import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/server.ts';

async function addProject(s: Awaited<ReturnType<typeof setup>>) {
  await s.login();
  const added = await s.call('POST', '/api/projects', {});
  return { id: added.json.id as string, changeId: added.headers.get('x-change-id')! };
}
const there = (db: any, sql: string, ...args: string[]) => !!db.prepare(sql).get(...args);

test('Undo of a project\'s add is refused when it has a "Who gets what" rule, and the rule stays', async (t) => {
  const s = await setup(); t.after(s.close);
  const { id, changeId } = await addProject(s);
  s.db.prepare("INSERT INTO assign_rules (id, project_id, sort, match, label_tech, label_plain) VALUES ('R-1',?,0,'{}','tech rule','Plain rule')").run(id);
  const r = await s.call('POST', `/api/undo/${changeId}`);
  assert.equal(r.status, 409, JSON.stringify(r.json));
  assert.equal(r.json.code, 'project_has_work');
  assert.ok(there(s.db, 'SELECT 1 FROM projects WHERE id=?', id));
  assert.ok(there(s.db, "SELECT 1 FROM assign_rules WHERE id='R-1'"));
});

test('Undo of a project\'s add is refused when it has a lesson, and the lesson stays', async (t) => {
  const s = await setup(); t.after(s.close);
  const { id, changeId } = await addProject(s);
  s.db.prepare("INSERT INTO lessons (id, project_id, text, source) VALUES ('L-1',?,'Keep it small','learned')").run(id);
  const r = await s.call('POST', `/api/undo/${changeId}`);
  assert.equal(r.status, 409, JSON.stringify(r.json));
  assert.equal(r.json.code, 'project_has_work');
  assert.ok(there(s.db, 'SELECT 1 FROM projects WHERE id=?', id));
  assert.ok(there(s.db, "SELECT 1 FROM lessons WHERE id='L-1'"));
});

test('Undo of a project\'s add with no rules or lessons still takes it back', async (t) => {
  const s = await setup(); t.after(s.close);
  const { id, changeId } = await addProject(s);
  const r = await s.call('POST', `/api/undo/${changeId}`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(!there(s.db, 'SELECT 1 FROM projects WHERE id=?', id));
});
