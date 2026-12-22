// Undo of an Undo for a task set aside for later whose held phases are gone: its wait is worded as every other held task is.
// One wait is worded one way everywhere (AGENTS.md rule 2, GOALS.md section 1).
import test from 'node:test';
import assert from 'node:assert/strict';
import { setPhase } from '../server/engine/apply.ts';
import { applyTriage } from '../server/engine/roles/pm.ts';
import { WAITING_PM } from '../server/engine/waiting.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const ANSWER = {
  decision: 'later', size: 'L', risk: 'medium', priority: 'high',
  priority_reason: 'It serves the first goal.',
  checks: [{ cmd: 'node --test test/battery.test.ts', expect: 'exit0' }],
  files: ['web/src/battery.tsx'],
};

test('a task put back on hold with no earlier hold uses the wording of every other held task', async (t) => {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c);
  seedProject(s.db, joinMachine(s.db).machine_id);
  addTask(s.db, 'N-2', 2, { stage: 'triage', title: 'Show the battery', checks: [], files: [] });
  setPhase(s.db, { id: 'N-2', project_id: 'p1' }, WAITING_PM, c.now);
  c.tick(5000);
  await s.login();
  const undoIt = async (id: string) => {
    const r = await s.call('POST', `/api/undo/${id}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.changeId as string;
  };

  const r = applyTriage(ctx, 'N-2', ANSWER);
  assert.ok(r.ok && r.stage === 'held');
  s.db.prepare("DELETE FROM phases WHERE task_id='N-2' AND phase='held'").run();

  await undoIt(await undoIt(r.changeId));
  assert.equal(one<{ stage: string }>(s.db, "SELECT stage FROM tasks WHERE id='N-2'").stage, 'held');
  const open = all<any>(s.db, "SELECT phase, cause_code, cause_tech, cause_plain FROM phases WHERE task_id='N-2' AND ended_at IS NULL");
  assert.equal(open.length, 1);
  const w = words('held');
  assert.equal(open[0].phase, 'held');
  assert.equal(open[0].cause_code, 'held');
  assert.equal(open[0].cause_tech, w.tech);
  assert.equal(open[0].cause_plain, w.plain);
  assert.equal(all(s.db, "SELECT * FROM questions WHERE task_id='N-2' AND state='open'").length, 0);
});
