// A finished change held for the owner's OK still counts as running work: a ready task on the same files waits for it
// (waiting_overlap, naming the held task), a ready task on other files goes on, and a task held for another reason does not count.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import type { BuildPayload } from '../shared/runner-api.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };

/** N-1 is task A, held with the given open wait, planning file x. B (N-2) is ready on x, C (N-3) is ready on y. */
function world(heldCause: string) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=3').run();
  seedProject(s.db, m.machine_id, { engineersMax: 3, files: ['x'] });
  s.db.prepare("UPDATE tasks SET stage='held', title='Change the x file' WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_tech, cause_plain, cause_plain_by, started_at) VALUES ('ph-a','N-1','p1','held',?,'t','Held.','template',?)")
    .run(heldCause, c.now);
  addTask(s.db, 'N-2', 2, { files: ['x'], title: 'Also change x' });
  c.tick(5000);
  const claim = () => claimWork(ctx, m.machine_id, SLOTS);
  const phase = (id: string) => one<any>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', id);
  return { s, c, claim, phase };
}
const idOf = (job: ReturnType<typeof claimWork>) => (job?.payload as BuildPayload | undefined)?.task.id;

test('a task on the same files as a change held for the OK gets no build, and waits for it by name', (t) => {
  const w = world('held_for_ok'); t.after(w.s.close);
  assert.equal(w.claim(), null);
  assert.equal(all(w.s.db, "SELECT 1 FROM jobs WHERE kind='build'").length, 0, 'no build job was made');
  const wait = w.phase('N-2');
  assert.equal(wait.phase, 'waiting_overlap');
  assert.equal(wait.cause_code, 'waiting_overlap');
  // The stored wait has no params column: `other` shows in the technical wording, `otherTitle` in the plain one.
  assert.match(wait.cause_tech, /N-1/, 'the held task is named');
  assert.match(wait.cause_plain, /Change the x file/);
  assert.equal(one<any>(w.s.db, "SELECT stage FROM tasks WHERE id='N-2'").stage, 'ready');
});

test('in the same world a task on another file is claimed', (t) => {
  const w = world('held_for_ok'); t.after(w.s.close);
  addTask(w.s.db, 'N-3', 3, { files: ['y'], title: 'Change y' });
  assert.equal(idOf(w.claim()), 'N-3');
  assert.equal(w.claim(), null);
  assert.equal(w.phase('N-2').phase, 'waiting_overlap');
});

test('a task held for another reason (stopped by the owner) does not block the same files', (t) => {
  const w = world('held_stopped'); t.after(w.s.close);
  assert.equal(idOf(w.claim()), 'N-2');
});
