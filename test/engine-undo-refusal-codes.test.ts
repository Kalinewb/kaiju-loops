// Two Undo refusals reach the caller of POST /api/undo with their code and technical wording, and write nothing:
// restore_need_gone (a person whose provider is gone) and restore_newer_work (a shaped idea whose task id is taken).
import test from 'node:test';
import assert from 'node:assert/strict';
import { words } from '../shared/words.ts';
import { addTask, all, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const snapshot = (db: ReturnType<typeof setup>['db']) => JSON.stringify({
  people: all(db, 'SELECT * FROM people ORDER BY id'),
  providers: all(db, 'SELECT * FROM providers ORDER BY id'),
  tasks: all(db, 'SELECT * FROM tasks ORDER BY id'),
  ideas: all(db, 'SELECT * FROM ideas ORDER BY id'),
  changes: all(db, 'SELECT * FROM changes ORDER BY id'),
});

test('Undo of a removal is refused with restore_need_gone when the person\'s provider is gone', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p1','N','Notch',1)").run();
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('v1','claude-code','Claude',1)").run();
  const added = await s.call('POST', '/api/projects/p1/people', { name: 'Ada', job_line: 'Builds things', template: 'engineer', provider_id: 'v1' });
  assert.equal(added.status, 201);
  const removed = await s.call('POST', `/api/undo/${added.headers.get('x-change-id')}`);
  assert.equal(removed.status, 200);
  assert.equal(all(s.db, 'SELECT 1 FROM people').length, 0);
  s.db.prepare("DELETE FROM providers WHERE id='v1'").run();

  const before = snapshot(s.db);
  const refused = await s.call('POST', `/api/undo/${removed.json.changeId}`);
  assert.equal(refused.status, 409);
  assert.equal(refused.json.code, 'restore_need_gone');
  assert.equal(refused.json.tech, words('restore_need_gone').tech);
  assert.equal(refused.json.error, words('restore_need_gone').plain);
  assert.equal(all(s.db, 'SELECT 1 FROM people').length, 0, 'the person is still not there');
  assert.equal(snapshot(s.db), before, 'a refused Undo writes nothing');
});

test('Undo of Shape it is refused with restore_newer_work when newer work has taken the task\'s place', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  seedProject(s.db, joinMachine(s.db).machine_id);
  s.db.prepare("INSERT INTO ideas (id, project_id, text, created_at) VALUES ('i1','p1','Team presets',1)").run();
  const shaped = await s.call('POST', '/api/ideas/i1/shape');
  assert.equal(shaped.status, 200);
  const taken = await s.call('POST', `/api/undo/${shaped.json.changeId}`);
  assert.equal(taken.status, 200);
  assert.equal(all(s.db, "SELECT 1 FROM tasks WHERE source='idea'").length, 0);
  // Newer work: another task now holds the id the shaped task had.
  addTask(s.db, 'N-2', 2, { title: 'Newer work' });
  const newer = JSON.stringify(all(s.db, "SELECT * FROM tasks WHERE id='N-2'"));

  const before = snapshot(s.db);
  const refused = await s.call('POST', `/api/undo/${taken.json.changeId}`);
  assert.equal(refused.status, 409);
  assert.equal(refused.json.code, 'restore_newer_work');
  assert.equal(refused.json.tech, words('restore_newer_work').tech);
  assert.equal(refused.json.error, words('restore_newer_work').plain);
  assert.equal(JSON.stringify(all(s.db, "SELECT * FROM tasks WHERE id='N-2'")), newer, 'the newer row is unchanged');
  assert.equal(snapshot(s.db), before, 'a refused Undo writes nothing');
});
