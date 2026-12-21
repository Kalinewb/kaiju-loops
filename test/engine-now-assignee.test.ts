// GET /api/now: each card says who has the task, in both wordings; a merged card says nobody.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { NowAnswer } from '../shared/now.ts';
import { T0, addTask, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

async function cards(t: { after: (f: () => void) => void }) {
  const s = setup({ app: { now: () => T0 + 60_000 } }); t.after(s.close);
  await s.login();
  seedProject(s.db, joinMachine(s.db).machine_id);
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO people (id, project_id, template, name, model_tier) VALUES ('pe1','p1','engineer','Ada','strong')").run();
  addTask(s.db, 'N-1', 1, { stage: 'ready' });                                  // nobody
  addTask(s.db, 'N-2', 2, { stage: 'ready' });                                  // kept by the owner
  addTask(s.db, 'N-3', 3, { stage: 'building' });                               // Ada
  addTask(s.db, 'N-4', 4, { stage: 'merged' });                                 // merged today, Ada's
  s.db.prepare("UPDATE tasks SET assignee_owner=1 WHERE id='N-2'").run();
  s.db.prepare("UPDATE tasks SET assignee_person_id='pe1' WHERE id IN ('N-3','N-4')").run();
  s.db.prepare("UPDATE tasks SET merged_at=? WHERE id='N-4'").run(T0);
  const r = await s.call('GET', `/api/now?since=${T0 - 1000}`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const a = r.json as NowAnswer;
  return (id: string) => a.cards.find((c) => c.id === id)!;
}

test('a ready card with nobody says it is not assigned yet, in both wordings', async (t) => {
  const c = await cards(t);
  assert.deepEqual(c('N-1').assignee, { tech: 'not assigned: no person chosen yet', plain: 'Not assigned yet.' });
});

test('a task the owner keeps says so in plain words', async (t) => {
  const c = await cards(t);
  const a = c('N-2').assignee!;
  assert.equal(a.plain, 'You said you will do this yourself, so the loop leaves it alone.');
  assert.ok(a.tech.length > 0 && a.tech !== a.plain);
});

test('a card with a person says their name, and template, name and tier for the technical view', async (t) => {
  const c = await cards(t);
  assert.deepEqual(c('N-3').assignee, { tech: 'engineer · Ada · strong', plain: 'Ada' });
});

test('a merged card has no assignee', async (t) => {
  const c = await cards(t);
  assert.equal(c('N-4').stage, 'merged');
  assert.equal('assignee' in c('N-4'), false);
});
