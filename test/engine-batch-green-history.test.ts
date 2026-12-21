// A green result that ends a red main line writes one line in the own history of each task it releases from the red
// wait, with a code and both wordings. Nothing is written for any other task, nor for a result that is not green.
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyBatchResult, startBatch } from '../server/engine/batch.ts';
import { setPhase } from '../server/engine/apply.ts';
import { isWordCode } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, joinMachine, one, seedProject } from './helpers/engine.ts';

const RED = { phase: 'waiting_red', cause: { code: 'waiting_red', params: { project: 'Notch', since: '09:00' } } } as never;

function world() {
  const s = setup();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  addTask(s.db, 'N-2', 2);
  s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at, red_since) VALUES ('p2','O','Other',?,'development',?,?)").run(m.machine_id, T0, T0 - 1000);
  s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, body, stage, stage_since, priority, kind, checks, files, created_at, updated_at) VALUES ('O-1','p2',1,'t','','ready',?,'medium','feature',?,'[]',?,?)").run(T0, '[{"cmd":"true","expect":"exit0"}]', T0, T0);
  s.db.prepare('UPDATE projects SET red_since=? WHERE id=?').run(T0 - 60_000, 'p1');
  const task = (id: string) => one<any>(s.db, 'SELECT id, project_id FROM tasks WHERE id=?', id);
  setPhase(s.db, task('N-1'), RED, T0);
  setPhase(s.db, task('N-2'), { phase: 'waiting_limit', cause: { code: 'waiting_limit', params: {} } } as never, T0);
  setPhase(s.db, task('O-1'), RED, T0);
  const lines = (id: string) => all<any>(s.db, "SELECT * FROM events WHERE task_id=? AND text_code='red_wait_ended'", id);
  const batch = () => startBatch(s.db, 'p1', 'sha1', T0 + 1000)!;
  return { s, lines, batch };
}

test('each released task gets exactly one line with a code and both wordings', (t) => {
  const w = world(); t.after(w.s.close);
  const id = w.batch();
  applyBatchResult(w.s.db, id, { result: 'green' }, T0 + 2000);
  const rows = w.lines('N-1');
  assert.equal(rows.length, 1);
  const e = rows[0];
  assert.equal(e.kind, 'green');
  assert.equal(e.actor_kind, 'system');
  assert.equal(e.text_plain_by, 'template');
  assert.equal(e.project_id, 'p1');
  assert.ok(isWordCode(e.text_code));
  assert.ok(e.text_tech.length > 0);
  assert.match(e.text_plain, /Notch/);
  assert.match(e.text_plain, /tests pass again/);
  assert.deepEqual(JSON.parse(e.data), { batch_id: id, sha: 'sha1' });
  // The project's own line stays.
  assert.equal(all(w.s.db, "SELECT 1 FROM events WHERE project_id='p1' AND task_id IS NULL AND kind='green'").length, 1);
});

test('a task of another project, a task with another wait, and a red or not_run result get none', (t) => {
  const w = world(); t.after(w.s.close);
  applyBatchResult(w.s.db, w.batch(), { result: 'red', failures: [{ cmd: 'npm test', exit: 1 }] }, T0 + 2000);
  const second = w.batch();
  applyBatchResult(w.s.db, second, { result: 'not_run' }, T0 + 3000);
  assert.equal(w.lines('N-1').length, 0);
  applyBatchResult(w.s.db, w.batch(), { result: 'green' }, T0 + 4000);
  assert.equal(w.lines('N-1').length, 1);
  assert.equal(w.lines('O-1').length, 0);
  assert.equal(w.lines('N-2').length, 0);
});

test('a second delivery of the same result writes nothing more', (t) => {
  const w = world(); t.after(w.s.close);
  const id = w.batch();
  applyBatchResult(w.s.db, id, { result: 'green' }, T0 + 2000);
  const r = applyBatchResult(w.s.db, id, { result: 'green' }, T0 + 3000);
  assert.equal(r.outcome, 'ignored');
  assert.equal(w.lines('N-1').length, 1);
});

test('GET /api/now still answers and its moves show the line with the task title', async (t) => {
  const w = world(); t.after(w.s.close);
  await w.s.login();
  applyBatchResult(w.s.db, w.batch(), { result: 'green' }, T0 + 2000);
  const r = await w.s.call('GET', `/api/now?since=${T0 - 1000}`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const title = one<any>(w.s.db, "SELECT title FROM tasks WHERE id='N-1'").title;
  const mine = r.json.moves.filter((m: any) => m.text.plain.includes('so this task can start'));
  assert.equal(mine.length, 1);
  assert.ok(mine[0].text.plain.startsWith(`${title}: `), mine[0].text.plain);
});
