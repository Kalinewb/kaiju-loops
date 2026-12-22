// Undoing a whole-row change to a task writes one line in the task's story, in all three wordings; the pin Undo and a
// refused Undo write none. These tests use the real app and its routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { UNDO_CHANGED_SINCE } from '../server/changes.ts';
import { setPhase } from '../server/engine/apply.ts';
import { applyTriage } from '../server/engine/roles/pm.ts';
import { WAITING_PM } from '../server/engine/waiting.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { addTask, all, T0, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';

const ANSWER = {
  decision: 'now', size: 'M', risk: 'medium', priority: 'high',
  priority_reason: 'It serves the first goal.',
  checks: [{ cmd: 'node --test test/battery.test.ts', expect: 'exit0' }],
  files: ['web/src/battery.tsx'],
};

function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  seedProject(s.db, joinMachine(s.db).machine_id);
  addTask(s.db, 'N-2', 2, { stage: 'triage', title: 'Show the battery', checks: [], files: [] });
  addTask(s.db, 'N-3', 3);
  setPhase(s.db, { id: 'N-2', project_id: 'p1' }, WAITING_PM, c.now);
  c.tick(5000);
  const moved = (id: string) => all<any>(s.db, "SELECT * FROM events WHERE task_id=? AND kind='moved' ORDER BY at, rowid", id).map((e) => ({ ...e }));
  return { s, c, ctx, moved };
}

test('Undo of the product manager\'s answer writes one line in the task\'s story, and the Now feed lists it', async (t) => {
  const w = world(); t.after(w.s.close);
  await w.s.login();
  const r = applyTriage(w.ctx, 'N-2', ANSWER);
  assert.ok(r.ok);
  const before = w.moved('N-2').length;

  const undone = await w.s.call('POST', `/api/undo/${r.changeId}`);
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  const fresh = w.moved('N-2').slice(before);
  assert.equal(fresh.length, 1);
  const e = fresh[0];
  assert.equal(e.actor_kind, 'owner');
  assert.equal(e.text_code, 'task_undone');
  assert.ok(e.text_plain.length > 0 && !e.text_plain.includes('N-2') && !e.text_plain.includes(r.changeId));
  assert.match(e.text_plain, /idea being shaped/);
  assert.match(e.text_plain, /in Ready/);
  assert.ok(e.text_tech.includes(r.changeId) && e.text_tech.includes('ready') && e.text_tech.includes('triage'));
  assert.deepEqual(JSON.parse(e.data), { from: 'ready', to: 'triage', change: r.changeId });
  assert.equal(e.text_plain, words('task_undone', { from: 'ready', to: 'triage', change: r.changeId }).plain);

  const now = await w.s.call('GET', `/api/now?since=${T0 - 1000}`);
  assert.equal(now.status, 200);
  assert.ok(now.json.moves.some((m: any) => m.text.plain === `Show the battery: ${e.text_plain}`), 'the moves feed lists it');

  // The Undo of that Undo is a change too, and writes its own line.
  const again = await w.s.call('POST', `/api/undo/${undone.json.changeId}`);
  assert.equal(again.status, 200, JSON.stringify(again.json));
  const redo = w.moved('N-2').slice(before + 1);
  assert.equal(redo.length, 1);
  assert.deepEqual(JSON.parse(redo[0].data), { from: 'triage', to: 'ready', change: undone.json.changeId });
  assert.match(redo[0].text_plain, /idea being shaped/);
});

test('a refused Undo writes no line', async (t) => {
  const w = world(); t.after(w.s.close);
  await w.s.login();
  const r = applyTriage(w.ctx, 'N-2', ANSWER);
  assert.ok(r.ok);
  w.s.db.prepare("UPDATE tasks SET hint='newer' WHERE id='N-2'").run();
  const before = w.moved('N-2').length;
  const refused = await w.s.call('POST', `/api/undo/${r.changeId}`);
  assert.equal(refused.status, 409);
  assert.match(JSON.stringify(refused.json), new RegExp(UNDO_CHANGED_SINCE.slice(0, 30)));
  assert.equal(w.moved('N-2').length, before);
});

test('the Undo of "Move to the top" writes no line', async (t) => {
  const w = world(); t.after(w.s.close);
  await w.s.login();
  const top = await w.s.call('POST', '/api/tasks/N-3/top');
  assert.equal(top.status, 200, JSON.stringify(top.json));
  const before = all(w.s.db, 'SELECT id FROM events').length;
  const undone = await w.s.call('POST', `/api/undo/${top.json.changeId}`);
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  assert.equal(all(w.s.db, 'SELECT id FROM events').length, before);
});
