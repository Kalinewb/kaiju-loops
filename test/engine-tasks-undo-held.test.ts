// Undo of Undo for a task that is held: it gets its wait and, when it was too big, its question back, in the real app.
// Every wait has a cause, and a held task always has an owner who can choose (docs/ARCHITECTURE.md, GOALS.md section 1).
import test from 'node:test';
import assert from 'node:assert/strict';
import { setPhase } from '../server/engine/apply.ts';
import { applyTriage } from '../server/engine/roles/pm.ts';
import { WAITING_PM } from '../server/engine/waiting.ts';
import { setup } from './helpers/server.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const ANSWER = {
  decision: 'now', size: 'L', risk: 'medium', priority: 'high',
  priority_reason: 'It serves the first goal.',
  checks: [{ cmd: 'node --test test/battery.test.ts', expect: 'exit0' }],
  files: ['web/src/battery.tsx'],
};

async function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  seedProject(s.db, joinMachine(s.db).machine_id);
  addTask(s.db, 'N-2', 2, { stage: 'triage', title: 'Show the battery', checks: [], files: [] });
  setPhase(s.db, { id: 'N-2', project_id: 'p1' }, WAITING_PM, c.now);
  c.tick(5000);
  await s.login();
  const stage = () => one<{ stage: string }>(s.db, "SELECT stage FROM tasks WHERE id='N-2'").stage;
  const open = () => all<any>(s.db, "SELECT phase, cause_code, cause_tech, cause_plain FROM phases WHERE task_id='N-2' AND ended_at IS NULL").map((p) => ({ ...p }));
  const openQuestions = () => all<any>(s.db, "SELECT * FROM questions WHERE task_id='N-2' AND state='open'").map((q) => ({ ...q }));
  /** What the owner sees in Needs you. */
  const needsYou = async () => (await s.call('GET', '/api/questions')).json.questions.filter((q: any) => q.taskId === 'N-2');
  /** Undo through the app, as the screen does; returns the id of the new line, which undoes it again. */
  const undoIt = async (id: string) => {
    const r = await s.call('POST', `/api/undo/${id}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.changeId as string;
  };
  return { s, c, ctx, stage, open, openQuestions, needsYou, undoIt };
}

test('a too-big answer undone and then redone holds the task again with its wait and its one question', async (t) => {
  const w = await world(); t.after(w.s.close);
  const r = applyTriage(w.ctx, 'N-2', ANSWER);
  assert.ok(r.ok && r.stage === 'held');
  const first = w.open();
  assert.deepEqual(first.map((p) => [p.phase, p.cause_code]), [['held', 'triage_too_big']]);
  assert.equal(w.openQuestions().length, 1);
  const asked = w.openQuestions()[0];

  // Undo: back in triage, waiting for the product manager, the question closed.
  const undone = await w.undoIt(r.changeId);
  assert.equal(w.stage(), 'triage');
  assert.deepEqual(w.open().map((p) => [p.phase, p.cause_code]), [['waiting_start', 'waiting_pm']]);
  assert.equal(w.openQuestions().length, 0);
  assert.equal((await w.needsYou()).length, 0);

  // Undo of the Undo: held again, with a cause and exactly one question that the owner can answer.
  const redone = await w.undoIt(undone);
  assert.equal(w.stage(), 'held');
  const held = w.open();
  assert.equal(held.length, 1);
  assert.equal(held[0].phase, 'held');
  assert.equal(held[0].cause_code, 'triage_too_big');
  assert.ok(held[0].cause_plain.length > 0);
  assert.equal(held[0].cause_plain, first[0].cause_plain, 'the cause is the one the product manager wrote');
  assert.equal(held[0].cause_tech, first[0].cause_tech);

  const needs = await w.needsYou();
  assert.equal(needs.length, 1);
  assert.equal(needs[0].body.plain, asked.body_plain);
  assert.deepEqual(needs[0].choices, [{ label: 'Build it anyway', action: 'retry', primary: true }, { label: 'Drop this task', action: 'drop' }]);
  assert.equal(needs[0].canDismiss, false, 'a held task is freed by choosing, not by dismissing');
  const q = w.openQuestions();
  assert.equal(q.length, 1);
  assert.equal(q[0].body_code, 'triage_too_big_question');
  assert.equal(q[0].body_tech, asked.body_tech);
  assert.equal(q[0].body_plain_by, 'template');
  assert.equal(one<{ n: number }>(w.s.db, "SELECT count(*) AS n FROM questions WHERE task_id='N-2' AND state='open'").n, 1);

  // A third Undo leaves no open question and one correct open phase.
  await w.undoIt(redone);
  assert.equal(w.stage(), 'triage');
  assert.deepEqual(w.open().map((p) => [p.phase, p.cause_code]), [['waiting_start', 'waiting_pm']]);
  assert.equal(w.openQuestions().length, 0);
  assert.equal((await w.needsYou()).length, 0);
  assert.equal(one<{ n: number }>(w.s.db, "SELECT count(*) AS n FROM phases WHERE task_id='N-2' AND ended_at IS NULL").n, 1);
});

test('the redone question can be answered, and answering it frees the task', async (t) => {
  const w = await world(); t.after(w.s.close);
  const r = applyTriage(w.ctx, 'N-2', ANSWER);
  assert.ok(r.ok);
  await w.undoIt(await w.undoIt(r.changeId));
  const [q] = await w.needsYou();
  const answered = await w.s.call('POST', `/api/questions/${q.id}/answer`, { choice: 'Build it anyway' });
  assert.equal(answered.status, 200, JSON.stringify(answered.json));
  assert.equal(w.stage(), 'ready');
  assert.deepEqual(w.open().map((p) => p.cause_code), ['waiting_start']);
  assert.equal(w.openQuestions().length, 0);
});

test('a task set aside for later comes back held with its cause and without a question', async (t) => {
  const w = await world(); t.after(w.s.close);
  const r = applyTriage(w.ctx, 'N-2', { ...ANSWER, decision: 'later' });
  assert.ok(r.ok && r.stage === 'held');
  const first = w.open();
  assert.equal(first[0].cause_code, 'triage_later');

  await w.undoIt(await w.undoIt(r.changeId));
  assert.equal(w.stage(), 'held');
  assert.deepEqual(w.open().map((p) => [p.phase, p.cause_code, p.cause_plain]), [['held', 'triage_later', first[0].cause_plain]]);
  assert.equal(w.openQuestions().length, 0, 'it was not too big, so the owner is not asked about size');
});

test('without an earlier held phase the cause comes from the size and the limit the product manager recorded', async (t) => {
  const w = await world(); t.after(w.s.close);
  const r = applyTriage(w.ctx, 'N-2', ANSWER);
  assert.ok(r.ok);
  const limit = JSON.parse(one<{ data: string }>(w.s.db, "SELECT data FROM events WHERE task_id='N-2' AND kind='moved'").data).too_big.limit as string;
  w.s.db.prepare("DELETE FROM phases WHERE task_id='N-2' AND phase='held'").run();

  await w.undoIt(await w.undoIt(r.changeId));
  const [phase] = w.open();
  assert.equal(w.open().length, 1);
  assert.equal(phase.phase, 'held');
  assert.equal(phase.cause_code, 'triage_too_big');
  assert.match(phase.cause_tech, new RegExp(`size L is above the limit of ${limit}`));
  assert.ok(phase.cause_plain.length > 0 && !/\bN-2\b/.test(phase.cause_plain));
  assert.equal(w.openQuestions().length, 1);
  assert.match(w.openQuestions()[0].body_tech, new RegExp(`size L is above the limit of ${limit}`));
});
