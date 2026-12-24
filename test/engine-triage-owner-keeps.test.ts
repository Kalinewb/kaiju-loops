// A task in triage that the owner keeps with "Me" is left alone: no triage job is handed out for it, a job that was
// running changes nothing, Plan says it is the owner's, and handed back it goes to the product manager again.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { PAUSED_SHAPINGS_MAX, shapedTomorrow } from '../server/engine/triage.ts';
import { words } from '../shared/words.ts';
import type { ClaimedJob, FinishRequest } from '../shared/runner-api.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

process.env.TZ = 'UTC';

const MINUTE = 60_000;
const ANSWER = {
  decision: 'now', size: 'M', risk: 'medium', priority: 'high', priority_reason: 'It serves the first goal.',
  checks: [{ cmd: 'node --test test/export.test.ts', expect: 'exit0' }], files: ['web/src/export.tsx', 'test/export.test.ts'],
};
const ok = (answer: unknown): FinishRequest => ({ result: { outcome: 'ok', answer } });
const REFUSED = ok({ ...ANSWER, checks: [] });
const FAILED: FinishRequest = { error: 'The disk is full.' };

/** A finished project with a loop in the given state; its seeded task N-1 is merged. */
async function world(t: TestContext, state: 'running' | 'stopped' = 'running') {
  const c = clock();
  const s = setup({ app: { now: () => c.now } });
  t.after(s.close);
  await s.login();
  const ctx = makeCtx(s.db, c);
  const machine = joinMachine(s.db).machine_id;
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, machine);
  s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  s.db.exec("UPDATE projects SET setup_state='ready'");
  s.db.prepare('UPDATE loops SET state=?').run(state);
  c.tick(5000);
  const claim = () => claimWork(ctx, machine, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob, body: FinishRequest = ok(ANSWER)) => finishWork(ctx, machine, job.id, body);
  const send = async () => {
    c.tick();
    const r = await s.call('POST', '/api/ideas', { text: 'Export the notes', project: 'N' });
    assert.equal(r.status, 201);
    const taskId = one<{ id: string }>(s.db, 'SELECT id FROM tasks WHERE source_ref=?', r.json.id).id;
    return { id: r.json.id as string, taskId };
  };
  /** The routes write the real time into updated_at, so it is set to the test's clock afterwards. */
  const touched = (id: string) => s.db.prepare('UPDATE tasks SET updated_at=? WHERE id=?').run(c.now, id);
  const assign = async (to: 'owner' | 'auto', taskId: string) => {
    c.tick();
    const r = await s.call('POST', `/api/tasks/${taskId}/assign`, { to });
    assert.equal(r.status, 200);
    touched(taskId);
    return r.json.changeId as string;
  };
  const undo = async (changeId: string, taskId: string) => {
    c.tick();
    assert.equal((await s.call('POST', `/api/undo/${changeId}`)).status, 200);
    touched(taskId);
  };
  const stage = (id: string) => one<{ stage: string }>(s.db, 'SELECT stage FROM tasks WHERE id=?', id).stage;
  const ideaState = (id: string) => one<{ state: string }>(s.db, 'SELECT state FROM ideas WHERE id=?', id).state;
  const waits = (id: string) => all<{ cause_code: string }>(s.db, 'SELECT cause_code FROM phases WHERE task_id=? AND ended_at IS NULL', id).map((p) => p.cause_code);
  const line = async (id: string) => (await s.call('GET', '/api/plan')).json.ideas.find((i: any) => i.id === id).status as { tech: string; plain: string };
  return { ...s, c, claim, finish, send, assign, undo, stage, ideaState, waits, line };
}

for (const [name, body] of [['refused answers', REFUSED], ['failures of the computer', FAILED]] as const) {
  test(`(1) after three ${name} a task the owner keeps gets no more triage jobs`, async (t) => {
    const w = await world(t);
    const idea = await w.send();
    for (let i = 0; i < 3; i++) { w.finish(w.claim()!, body); w.c.tick(5 * MINUTE); }
    assert.equal(w.claim(), null);
    await w.assign('owner', idea.taskId);
    assert.equal(w.claim(), null);
    w.c.tick(60 * MINUTE);
    assert.equal(w.claim(), null);
  });
}

test('(2) another task in triage of the same project is still given out', async (t) => {
  const w = await world(t);
  const kept = await w.send();
  const other = await w.send();
  await w.assign('owner', kept.taskId);
  const job = w.claim()!;
  assert.equal(job.payload.task.id, other.taskId);
  w.finish(job);
  assert.notEqual(w.claim()?.payload.kind, 'role', 'the kept task is not given out after it either');
});

const endings: [string, FinishRequest][] = [
  ['an answer "now"', ok(ANSWER)],
  ['an answer "never"', ok({ ...ANSWER, decision: 'never' })],
  ['a refused answer', REFUSED],
  ['a limit', { result: { outcome: 'limit', limit: { window: 'five_hour', tech: 'five_hour limit' }, detail: 'limit' } }],
  ['a failure of the computer', { result: { outcome: 'env_failed', detail: 'No provider is set for this work.' } }],
];
for (const [name, body] of endings) {
  test(`(3) taken while the product manager works, then ${name}: nothing changes but the wait`, async (t) => {
    const w = await world(t);
    const idea = await w.send();
    const job = w.claim()!;
    await w.assign('owner', idea.taskId);
    w.finish(job, body);
    assert.equal(w.stage(idea.taskId), 'triage');
    assert.equal(w.ideaState(idea.id), 'shaping');
    assert.deepEqual(w.waits(idea.taskId), ['waiting_pm']);
    assert.equal(one<{ state: string }>(w.db, 'SELECT state FROM jobs WHERE id=?', job.id).state, 'done');
  });
}

for (const back of ['auto', 'undo'] as const) {
  test(`(4) handed back with ${back}, the task is given to the product manager again`, async (t) => {
    const w = await world(t);
    const idea = await w.send();
    const changeId = await w.assign('owner', idea.taskId);
    assert.equal(w.claim(), null);
    if (back === 'auto') await w.assign('auto', idea.taskId); else await w.undo(changeId, idea.taskId);
    assert.equal(w.claim()!.payload.task.id, idea.taskId);
  });
}

test('(5) in a paused project a kept idea is not shaped and takes no place before the others', async (t) => {
  const w = await world(t, 'stopped');
  const kept = await w.send();
  const ideas = [];
  for (let i = 0; i < PAUSED_SHAPINGS_MAX; i++) ideas.push(await w.send());
  const last = ideas.at(-1)!;
  assert.equal(shapedTomorrow(w.db, 'p1', last.taskId, w.c.now), true, 'with the first idea in front, the last one waits a day');
  await w.assign('owner', kept.taskId);
  assert.equal(shapedTomorrow(w.db, 'p1', last.taskId, w.c.now), false);
  let n = 0;
  for (let job = w.claim(); job; job = w.claim()) {
    assert.notEqual(job.payload.task.id, kept.taskId);
    w.finish(job); w.c.tick(); n++;
    assert.ok(n <= PAUSED_SHAPINGS_MAX, 'claims end');
  }
  assert.equal(n, PAUSED_SHAPINGS_MAX);
  assert.equal(w.stage(kept.taskId), 'triage');
});

for (const state of ['running', 'stopped'] as const) {
  test(`(6) Plan says a kept idea is the owner's, in a ${state} project`, async (t) => {
    const w = await world(t, state);
    const kept = await w.send();
    const other = await w.send();
    const before = await w.line(other.id);
    await w.assign('owner', kept.taskId);
    const mine = words('assign_owner');
    assert.deepEqual(await w.line(kept.id), { tech: mine.tech, plain: mine.plain });
    assert.deepEqual(await w.line(other.id), before);
    assert.match(before.plain, /product manager/i);
    // A computer that is away changes nothing about whose task it is.
    w.db.prepare("UPDATE machines SET state='asleep'").run();
    assert.deepEqual(await w.line(kept.id), { tech: mine.tech, plain: mine.plain });
  });
}
