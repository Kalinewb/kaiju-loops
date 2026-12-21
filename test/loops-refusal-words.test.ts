// The three refusals of the loops routes: a status, a code, a technical and a plain wording; nothing is written.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LOOPS_REFUSAL_CODES, words } from '../shared/words.ts';
import { joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const count = (s: ReturnType<typeof setup>, table: 'loops' | 'changes') => one<{ n: number }>(s.db, `SELECT COUNT(*) AS n FROM ${table}`).n;

function expectRefusal(r: { status: number; json: any }, status: number, code: (typeof LOOPS_REFUSAL_CODES)[number]) {
  const w = words(code);
  assert.equal(r.status, status);
  assert.equal(r.json.code, code);
  assert.equal(r.json.tech, w.tech);
  assert.equal(r.json.error, w.plain);
}

test('every loops refusal code has both wordings, and the plain one has no path in it', () => {
  for (const code of LOOPS_REFUSAL_CODES) {
    const w = words(code);
    assert.ok(w.tech && w.plain && w.tech !== w.plain, code);
    assert.ok(!/[A-Za-z]\/[A-Za-z]/.test(w.plain), code);
  }
});

test('the plain sentences are the ones people already read', () => {
  assert.equal(words('loops_not_set_up').plain, 'Finish setting up this project before you start its loop. Nothing was changed.');
  assert.equal(words('loops_no_machine').plain, 'Choose the machine this project runs on before you start its loop. Nothing was changed.');
  assert.equal(words('loops_no_loop_row').plain, 'A loop cannot be removed on its own, so nothing was changed.');
});

test('starting a project that is not set up is refused with loops_not_set_up, and nothing is written', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const machine = joinMachine(s.db).machine_id;
  const made = await s.call('POST', '/api/projects', { name: 'Draft', repo_url: 'https://github.com/example/x.git', machine_id: machine });
  const loops = count(s, 'loops'), changes = count(s, 'changes');
  const r = await s.call('POST', `/api/loops/${made.json.id}/start`);
  expectRefusal(r, 400, 'loops_not_set_up');
  assert.equal(count(s, 'loops'), loops);
  assert.equal(count(s, 'changes'), changes);
});

test('starting a ready project with no machine is refused with loops_no_machine, and nothing is written', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const made = await s.call('POST', '/api/projects', { name: 'Ready', repo_url: 'https://github.com/example/x.git', machine_id: null });
  s.db.prepare("UPDATE projects SET setup_state='ready', machine_id=NULL WHERE id=?").run(made.json.id);
  const loops = count(s, 'loops'), changes = count(s, 'changes');
  const r = await s.call('POST', `/api/loops/${made.json.id}/start`);
  expectRefusal(r, 400, 'loops_no_machine');
  assert.equal(count(s, 'loops'), loops);
  assert.equal(count(s, 'changes'), changes);
});

test('an Undo line for a loop that has no row to put back is refused with loops_no_loop_row', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  // A line whose "before" is nothing and whose "after" is nothing matches a missing row, so Undo reaches the writer over HTTP.
  s.db.prepare("INSERT INTO changes (id, at, actor, via, table_name, row_id, before, after) VALUES ('c1', 1, 'owner', 'test', 'loops', 'nope', NULL, NULL)").run();
  const r = await s.call('POST', '/api/undo/c1');
  expectRefusal(r, 409, 'loops_no_loop_row');
  assert.equal(count(s, 'loops'), 0);
  assert.equal(count(s, 'changes'), 1);
});

test('LOOPS_REFUSAL_CODES lists exactly the three codes', () => {
  assert.deepEqual([...LOOPS_REFUSAL_CODES], ['loops_not_set_up', 'loops_no_machine', 'loops_no_loop_row']);
});
