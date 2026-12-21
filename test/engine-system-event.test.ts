// The one helper that writes a project's system events: the row it writes, and the once-per-red-commit rule.
import test from 'node:test';
import assert from 'node:assert/strict';
import { systemEvent, systemEventOnce } from '../server/engine/system-event.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { all, joinMachine, seedProject } from './helpers/engine.ts';

function world() {
  const s = setup();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { loop: true, projectStage: 'maintained' });
  const rows = (code: string) => all<any>(s.db, 'SELECT * FROM events WHERE text_code=? ORDER BY rowid', code);
  return { s, rows };
}

test('systemEvent writes a system row with template wording, the kind, the words and the data as JSON', (t) => {
  const w = world(); t.after(w.s.close);
  const text = words('bisect_given_up');
  systemEvent(w.s.db, { at: 123, projectId: 'p1', taskId: null, kind: 'red', text, data: { a: 1 } });
  systemEvent(w.s.db, { at: 124, projectId: 'p1', taskId: 'N-1', kind: 'green', text, data: {} });
  const [a, b] = w.rows(text.code);
  assert.equal(a.actor_kind, 'system'); assert.equal(a.text_plain_by, 'template'); assert.equal(a.kind, 'red');
  assert.equal(a.at, 123); assert.equal(a.project_id, 'p1'); assert.equal(a.task_id, null);
  assert.equal(a.text_tech, text.tech); assert.equal(a.text_plain, text.plain);
  assert.deepEqual(JSON.parse(a.data), { a: 1 });
  assert.equal(b.task_id, 'N-1'); assert.equal(b.kind, 'green');
});

test('systemEventOnce writes once per project, code and red sha', (t) => {
  const w = world(); t.after(w.s.close);
  const db = w.s.db;
  db.prepare("INSERT INTO projects (id, key, name, machine_id, repo_url, main_branch, stage, created_at) SELECT 'p2', 'P2', 'Other', machine_id, repo_url, main_branch, stage, created_at FROM projects WHERE id='p1'").run();
  const once = (projectId: string, code: string, red: string) =>
    systemEventOnce(db, { at: 1, projectId, kind: 'red', text: words(code), data: {}, oncePerRed: red });
  assert.equal(once('p1', 'bisect_given_up', 'sha1'), true);
  assert.equal(once('p1', 'bisect_given_up', 'sha1'), false);
  assert.equal(w.rows('bisect_given_up').length, 1);
  assert.deepEqual(JSON.parse(w.rows('bisect_given_up')[0].data), { red: 'sha1' });
  assert.equal(w.rows('bisect_given_up')[0].task_id, null);
  assert.equal(once('p1', 'bisect_given_up', 'sha2'), true);
  assert.equal(once('p1', 'bisect_no_command', 'sha1'), true);
  assert.equal(once('p2', 'bisect_given_up', 'sha1'), true);
  assert.equal(w.rows('bisect_given_up').length, 3);
  assert.equal(w.rows('bisect_no_command').length, 1);
});
