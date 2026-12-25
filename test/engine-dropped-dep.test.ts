// A dropped task holds nobody up: what waited for it goes on without it, and its history says so (server/engine/open-deps.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import type { FinishRequest } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { addTask, all, joinMachine, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

/** A running loop with N-1 and N-2, where N-2 waits for N-1. */
async function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const machine = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, machine.machine_id, { maxAttempts: 2, engineersMax: 5 });
  addTask(s.db, 'N-2', 2, { title: 'Show the battery' });
  const dependsOn = (id: string, dep: string) => s.db.prepare('INSERT INTO task_deps (task_id, dep_id) VALUES (?,?)').run(id, dep);
  dependsOn('N-2', 'N-1');
  const claim = () => claimWork(s.app.engine, machine.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: { id: string }, body: FinishRequest) => finishWork(s.app.engine, machine.machine_id, job.id, body);
  const stage = (id: string) => one<{ stage: string }>(s.db, 'SELECT stage FROM tasks WHERE id=?', id).stage;
  const wait = (id: string) => one<any>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', id);
  const lines = (id: string) => all<any>(s.db, "SELECT * FROM events WHERE task_id=? AND text_code='deps_dropped'", id);
  const why = async (id: string) => (await s.call('GET', '/api/queue')).json.tasks.find((q: { id: string }) => q.id === id).why;
  /** Builds N-1, which asks the owner a question and is put on hold. */
  const hold = () => {
    const job = claim()!;
    assert.equal(job.payload.task.id, 'N-1');
    finish(job, { result: { outcome: 'needs_you', files_changed: [], question: 'Which one?' } });
    assert.equal(stage('N-1'), 'held');
  };
  /** The owner answers the question about N-1 with the choice that drops it. */
  const drop = async (): Promise<string> => {
    const [question] = (await s.call('GET', '/api/questions')).json.questions;
    const choice = question.choices.find((c: { label: string }) => c.label.startsWith('Drop')).label;
    const r = await s.call('POST', `/api/questions/${question.id}/answer`, { choice });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(stage('N-1'), 'dropped');
    return r.json.changeId;
  };
  return { s, claim, finish, stage, wait, lines, why, hold, drop, dependsOn };
}

const reason = (deps: string, count: number) => { const w = words('waiting_deps', { deps, count }); return { tech: w.tech, plain: w.plain }; };
/** The texts while N-1, with the title 'Task N-1', is on hold for the owner. */
const onOwner = () => { const w = words('waiting_deps_owner', { deps: 'N-1', owner: 'N-1', count: 1, n: 1, title: 'Task N-1' }); return { tech: w.tech, plain: w.plain }; };

test('a task waits while the earlier one is on hold, and starts once the owner drops it; Plan agrees', async (t) => {
  const w = await world(t);
  w.hold();
  assert.equal(w.claim(), null);
  assert.equal(w.wait('N-2').phase, 'waiting_deps');
  assert.deepEqual(await w.why('N-2'), onOwner());

  await w.drop();
  assert.notDeepEqual(await w.why('N-2'), onOwner());
  assert.equal(w.claim()?.payload.task.id, 'N-2');
  assert.equal(w.stage('N-2'), 'building');
});

test('Undo of the drop, before the task has started, makes it wait again', async (t) => {
  const w = await world(t);
  w.hold();
  assert.equal(w.claim(), null);
  const changeId = await w.drop();
  const undone = await w.s.call('POST', `/api/undo/${changeId}`, {});
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  assert.equal(w.claim(), null);
  assert.equal(w.stage('N-2'), 'ready');
  assert.equal(w.wait('N-2').cause_code, 'waiting_deps_owner');
  assert.deepEqual(await w.why('N-2'), onOwner());
  assert.equal(w.lines('N-2').length, 0);
});

test('with one dropped and one building, the task still waits, and only the building one is named', async (t) => {
  const w = await world(t);
  w.hold();
  // Added once N-1 has had its turn: a task being built with no named files would keep it from starting.
  addTask(w.s.db, 'N-3', 3, { stage: 'building' });
  w.dependsOn('N-2', 'N-3');
  await w.drop();
  assert.equal(w.claim(), null);
  assert.equal(w.wait('N-2').cause_tech, reason('N-3', 1).tech);
  assert.deepEqual(await w.why('N-2'), reason('N-3', 1));
});

test('the history of the started task says once what it goes on without, also after a second attempt', async (t) => {
  const w = await world(t);
  w.hold();
  await w.drop();
  w.finish(w.claim()!, { result: { outcome: 'no_change', files_changed: [] } });
  assert.equal(w.claim()?.payload.task.id, 'N-2');
  assert.equal(one<{ n: number }>(w.s.db, "SELECT count(*) AS n FROM attempts WHERE task_id='N-2'").n, 2);
  const lines = w.lines('N-2');
  assert.equal(lines.length, 1);
  assert.equal(lines[0].kind, 'moved');
  assert.equal(lines[0].text_tech, 'goes on without dropped N-1');
  assert.equal(lines[0].text_plain, 'Goes on without "Task N-1", which was dropped.');
  assert.deepEqual(JSON.parse(lines[0].data), { dropped: ['N-1'] });
});

test('the words name no id, count more than one, and do without a title', () => {
  assert.equal(words('deps_dropped', { deps: 'N-1', count: 1, title: 'Read the battery' }).plain, 'Goes on without "Read the battery", which was dropped.');
  assert.equal(words('deps_dropped', { deps: 'N-1, N-3', count: 2, title: 'Read the battery' }).plain, 'Goes on without 2 earlier tasks that were dropped.');
  assert.equal(words('deps_dropped', { deps: 'N-1, N-3', count: 2 }).tech, 'goes on without dropped N-1, N-3');
  assert.equal(words('deps_dropped').plain, 'Goes on without an earlier task, which was dropped.');
});

test('a task whose earlier tasks are all merged starts without such a line', async (t) => {
  const w = await world(t);
  w.s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  assert.equal(w.claim()?.payload.task.id, 'N-2');
  assert.equal(w.lines('N-2').length, 0);
});

test('a task the product manager drops in triage holds nobody up either', async (t) => {
  const w = await world(t);
  w.s.db.prepare("UPDATE tasks SET stage='triage', checks='[]' WHERE id='N-1'").run();
  const job = w.claim()!;
  assert.equal(job.payload.kind, 'role');
  assert.equal(w.claim(), null);
  assert.equal(w.wait('N-2').phase, 'waiting_deps');
  w.finish(job, { result: { outcome: 'ok', answer: { decision: 'never', size: 'M', risk: 'medium', priority: 'high', priority_reason: 'Not wanted.', checks: [{ cmd: 'node --test test/a.test.ts', expect: 'exit0' }], files: ['a.ts'] } } });
  assert.equal(w.stage('N-1'), 'dropped');
  assert.equal(w.claim()?.payload.task.id, 'N-2');
  assert.equal(w.lines('N-2').length, 1);
});
