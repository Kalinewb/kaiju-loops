// "Send it back" on a finished change that waits for the owner's OK takes the owner's words: the next engineer is told
// what should be different, and one Undo takes the answer and those words back together.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { HINT_MAX } from '../shared/task-detail.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const slots = { free_engineer_slots: 1, free_test_slots: 1 };
const QUIET: JobResult = { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: 'fine' } };
const SENT_BACK = 'The owner looked at the finished change and sent it back. What should be different: ';

/** A finished change that waits for the owner's OK, with `hint` on the task from before. */
async function world(t: TestContext, hint: string | null = null) {
  const s = setup(); t.after(s.close);
  await s.login();
  const ctx = makeCtx(s.db, clock());
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("UPDATE projects SET approvals='[\"every_change\"]'").run();
  s.db.prepare('UPDATE tasks SET hint=?').run(hint);
  const claim = () => claimWork(ctx, m.machine_id, slots)!;
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  finish(claim(), { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['README.md'] });
  finish(claim(), { outcome: 'passed' });
  finish(claim(), QUIET);

  const task = () => one<{ stage: string; hint: string | null }>(s.db, "SELECT stage, hint FROM tasks WHERE id='N-1'");
  const question = () => ({ ...one<{ id: string; state: string; answer: string | null }>(s.db, 'SELECT id, state, answer FROM questions') });
  const attempt = () => ({ ...one<{ ended_at: number | null; outcome: string | null; counted: number; fail_code: string | null }>(s.db, 'SELECT ended_at, outcome, counted, fail_code FROM attempts WHERE n=1') });
  const answer = (choice: string, text?: string) => s.call('POST', `/api/questions/${question().id}/answer`, { choice, ...(text === undefined ? {} : { text }) });
  const undo = async (changeId: string) => {
    const r = await s.call('POST', `/api/undo/${changeId}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.changeId as string;
  };
  const giveHint = async (text: string) => {
    const r = await s.call('POST', '/api/tasks/N-1/hint', { text });
    assert.equal(r.status, 200, JSON.stringify(r.json));
  };
  const mergeJobs = () => all(s.db, "SELECT 1 FROM jobs WHERE kind='merge'").length;

  assert.equal(task().stage, 'held');
  return { ...s, claim, task, question, attempt, answer, undo, giveHint, mergeJobs };
}
type World = Awaited<ReturnType<typeof world>>;

/** The change waits for the OK again: held, the question open, the attempt open, the hint as it was. */
function assertWaiting(w: World, hint: string | null) {
  assert.deepEqual({ ...w.task() }, { stage: 'held', hint });
  assert.equal(w.question().state, 'open');
  assert.equal(w.question().answer, null);
  assert.deepEqual(w.attempt(), { ended_at: null, outcome: null, counted: 0, fail_code: null });
}

function assertSentBack(w: World, hint: string | null) {
  assert.deepEqual({ ...w.task() }, { stage: 'ready', hint });
  assert.equal(w.question().state, 'answered');
  assert.equal(w.question().answer, 'Send it back');
  const a = w.attempt();
  assert.ok(a.ended_at !== null);
  assert.equal(a.outcome, 'stopped');
  assert.equal(a.counted, 0);
}

test('"Send it back" with a text ends the attempt and the next engineer is told what should be different', async (t) => {
  const w = await world(t);
  const r = await w.answer('Send it back', '  The button should say Save.  ');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assertSentBack(w, `${SENT_BACK}The button should say Save.`);
  const build = w.claim();
  assert.equal(build.payload.kind, 'build');
  assert.equal((build.payload as { task: { hint: string } }).task.hint, `${SENT_BACK}The button should say Save.`);
});

for (const earlier of ['Keep it small.', null]) {
  test(`one Undo brings the waiting change back with ${earlier ? 'the earlier hint' : 'no hint'}, and can itself be undone`, async (t) => {
    const w = await world(t, earlier);
    const r = await w.answer('Send it back', 'Use the old name.');
    assertSentBack(w, `${SENT_BACK}Use the old name.`);

    const redo = await w.undo(r.json.changeId);
    assertWaiting(w, earlier);

    const again = await w.undo(redo);
    assertSentBack(w, `${SENT_BACK}Use the old name.`);

    await w.undo(again);
    assertWaiting(w, earlier);
    assert.equal((await w.answer('Merge it')).status, 200);
    assert.equal(w.task().stage, 'merging');
    assert.equal(w.mergeJobs(), 1);
  });
}

for (const text of [undefined, '   \n ']) {
  const what = text === undefined ? 'without a text' : 'with a blank text';
  test(`"Send it back" ${what} leaves an earlier hint, and Undo works as before`, async (t) => {
    const w = await world(t, 'Keep it small.');
    const r = await w.answer('Send it back', text);
    assertSentBack(w, 'Keep it small.');
    await w.undo(r.json.changeId);
    assertWaiting(w, 'Keep it small.');
  });

  test(`"Send it back" ${what} is undone also after a later hint, which stays`, async (t) => {
    const w = await world(t, 'Keep it small.');
    const r = await w.answer('Send it back', text);
    await w.giveHint('After.');
    await w.undo(r.json.changeId);
    assertWaiting(w, 'After.');
  });
}

for (const [choice, stage] of [['Merge it', 'merging'], ['Drop it', 'dropped']]) {
  test(`a text sent with "${choice}" changes no hint`, async (t) => {
    const w = await world(t, 'Keep it small.');
    // Also one that would be too long: what is not read is not refused.
    const r = await w.answer(choice, 'x'.repeat(HINT_MAX + 1));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual({ ...w.task() }, { stage, hint: 'Keep it small.' });
  });
}

test('a text that is too long is refused and nothing changes', async (t) => {
  const w = await world(t, 'Keep it small.');
  assert.equal(HINT_MAX, 1000);
  const r = await w.answer('Send it back', 'x'.repeat(1001));
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'hint_too_long');
  assertWaiting(w, 'Keep it small.');
});

test('the list says the approval takes a text while its task is on hold', async (t) => {
  const w = await world(t);
  const listed = async () => (await w.call('GET', '/api/questions')).json.questions[0];
  assert.equal((await listed()).takesAnswer, true);
  w.db.prepare("UPDATE tasks SET stage='ready' WHERE id='N-1'").run();
  assert.equal('takesAnswer' in await listed(), false);
});
