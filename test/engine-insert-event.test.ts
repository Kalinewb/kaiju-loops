// insertEvent is the only statement that writes an events row; its callers write what they wrote before it existed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { claimWork } from '../server/engine/claim.ts';
import { insertEvent, systemEvent } from '../server/engine/system-event.ts';
import { setPhase } from '../server/engine/apply.ts';
import { applyTriage } from '../server/engine/roles/pm.ts';
import { WAITING_PM } from '../server/engine/waiting.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { addTask, all, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';

function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  return { s, c, ctx, m };
}

test('insertEvent writes every column it is given: a person actor, a null task, a plain_by other than template', (t) => {
  const w = world(); t.after(w.s.close);
  const text = words('bisect_given_up');
  insertEvent(w.s.db, { at: 77, projectId: 'p1', taskId: null, actorKind: 'person', actorId: 'person-9', kind: 'escalated', text, plainBy: 'model', data: { x: [1] } });
  insertEvent(w.s.db, { at: 78, projectId: 'p1', taskId: 'N-1', actorKind: 'runner', actorId: null, kind: 'green', text, plainBy: 'template', data: {} });
  const [a, b] = all<any>(w.s.db, 'SELECT * FROM events WHERE kind IN (\'escalated\',\'green\') ORDER BY at');
  assert.ok(a.id && b.id && a.id !== b.id);
  assert.equal(a.at, 77); assert.equal(a.project_id, 'p1'); assert.equal(a.task_id, null);
  assert.equal(a.actor_kind, 'person'); assert.equal(a.actor_id, 'person-9'); assert.equal(a.kind, 'escalated');
  assert.equal(a.text_code, text.code); assert.equal(a.text_tech, text.tech); assert.equal(a.text_plain, text.plain);
  assert.equal(a.text_plain_by, 'model'); assert.deepEqual(JSON.parse(a.data), { x: [1] });
  assert.equal(b.task_id, 'N-1'); assert.equal(b.actor_kind, 'runner'); assert.equal(b.actor_id, null); assert.equal(b.text_plain_by, 'template');
});

test('systemEvent leaves a system row with no actor id and template wording', (t) => {
  const w = world(); t.after(w.s.close);
  const text = words('bisect_given_up');
  systemEvent(w.s.db, { at: 5, projectId: 'p1', taskId: null, kind: 'red', text, data: { a: 1 } });
  const e = all<any>(w.s.db, 'SELECT * FROM events WHERE text_code=?', text.code)[0];
  assert.equal(e.actor_kind, 'system'); assert.equal(e.actor_id, null); assert.equal(e.kind, 'red');
  assert.equal(e.text_plain_by, 'template'); assert.deepEqual(JSON.parse(e.data), { a: 1 });
});

test('eventRow, through the claim of a task, leaves its row with the actor, kind, wording origin and data it always had', (t) => {
  const w = world(); t.after(w.s.close);
  w.c.tick(5000);
  assert.ok(claimWork(w.ctx, w.m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 }));
  const rows = all<any>(w.s.db, "SELECT * FROM events WHERE task_id='N-1'");
  assert.equal(rows.length, 1);
  const e = rows[0];
  assert.equal(e.actor_kind, 'runner'); assert.equal(e.actor_id, w.m.machine_id); assert.equal(e.kind, 'assigned');
  assert.equal(e.text_code, 'assign_free'); assert.equal(e.text_plain_by, 'template');
  assert.deepEqual(JSON.parse(e.data), { attempt: 1, machine: w.m.machine_id, tier: 'standard' });
});

test('the owner\'s Undo of a task move leaves an owner row: kind moved, no actor id, template wording, from/to/change data', async (t) => {
  const w = world(); t.after(w.s.close);
  await w.s.login();
  addTask(w.s.db, 'N-2', 2, { stage: 'triage', title: 'Show the battery', checks: [], files: [] });
  setPhase(w.s.db, { id: 'N-2', project_id: 'p1' }, WAITING_PM, w.c.now);
  w.c.tick(5000);
  const r = applyTriage(w.ctx, 'N-2', {
    decision: 'now', size: 'M', risk: 'medium', priority: 'high', priority_reason: 'It serves the first goal.',
    checks: [{ cmd: 'node --test test/battery.test.ts', expect: 'exit0' }], files: ['web/src/battery.tsx'],
  });
  assert.ok(r.ok);
  const pm = all<any>(w.s.db, "SELECT * FROM events WHERE task_id='N-2' AND kind='moved'")[0];
  assert.equal(pm.actor_kind, 'system'); assert.equal(pm.actor_id, null); assert.equal(pm.text_plain_by, 'template');
  const undone = await w.s.call('POST', `/api/undo/${r.changeId}`);
  assert.equal(undone.status, 200);
  const rows = all<any>(w.s.db, "SELECT * FROM events WHERE task_id='N-2' AND kind='moved' ORDER BY at, rowid");
  const e = rows[rows.length - 1];
  assert.equal(e.actor_kind, 'owner'); assert.equal(e.actor_id, null); assert.equal(e.text_code, 'task_undone');
  assert.equal(e.text_plain_by, 'template');
  assert.deepEqual(JSON.parse(e.data), { from: 'ready', to: 'triage', change: r.changeId });
});

test('only one file under server/ holds the statement that inserts into events', () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const n of readdirSync(dir)) {
      const p = join(dir, n);
      if (statSync(p).isDirectory()) walk(p); else if (p.endsWith('.ts')) files.push(p);
    }
  };
  walk('server');
  const holders = files.filter((f) => readFileSync(f, 'utf8').includes('INSERT INTO events'));
  assert.ok(holders.length <= 1, `more than one file inserts into events: ${holders.join(', ')}`);
  assert.deepEqual(holders, [join('server', 'engine', 'system-event.ts')]);
});
