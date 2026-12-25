// A task further down a chain says when the chain waits for the owner (server/engine/open-deps.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { setPhase } from '../server/engine/apply.ts';
import { claimWork } from '../server/engine/claim.ts';
import { depsWait } from '../server/engine/open-deps.ts';
import { finishWork } from '../server/engine/report.ts';
import { words } from '../shared/words.ts';
import { T0, addTask, joinMachine, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const TODAY = 'Waiting for an earlier task to be finished first.';
const DIRECT = 'Waiting for "Read the battery", which waits for you.';
const FURTHER = 'Waiting for an earlier task. It cannot be finished before "Read the battery", which waits for you.';

/** A running loop with N-1 ("Read the battery") and as many more ready tasks as a test adds. */
async function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const machine = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, machine.machine_id, { maxAttempts: 2, engineersMax: 5 });
  s.db.prepare("UPDATE tasks SET title='Read the battery' WHERE id='N-1'").run();
  const add = (...ns: number[]) => { for (const n of ns) addTask(s.db, `N-${n}`, n, { title: `Task ${n}` }); };
  const after = (id: string, dep: string) => s.db.prepare('INSERT INTO task_deps (task_id, dep_id) VALUES (?,?)').run(id, dep);
  const claim = () => claimWork(s.app.engine, machine.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  /** Puts a task in a stage, with the open wait the engine would record for the cause. */
  const put = (id: string, stage: string, cause?: string, keptByOwner = false) => {
    s.db.prepare('UPDATE tasks SET stage=?, assignee_owner=? WHERE id=?').run(stage, keptByOwner ? 1 : 0, id);
    if (cause) setPhase(s.db, { id, project_id: 'p1' }, { phase: stage === 'triage' ? 'waiting_start' : 'held', cause: { code: cause, params: { n: 3 } } }, T0);
  };
  /** Checks that both the recorded wait and Plan's queue say this about the task. */
  const shows = async (id: string, code: string, tech: string, plain: string) => {
    const p = one<{ phase: string; cause_code: string; cause_tech: string; cause_plain: string }>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', id);
    assert.deepEqual({ phase: p.phase, code: p.cause_code, tech: p.cause_tech, plain: p.cause_plain }, { phase: 'waiting_deps', code, tech, plain });
    const why = (await s.call('GET', '/api/queue')).json.tasks.find((q: { id: string }) => q.id === id).why;
    assert.deepEqual(why, { tech, plain });
  };
  /** Claims, then checks. Twice: the first claim may be taken by the product manager's job for an earlier task. */
  const says = async (id: string, code: string, tech: string, plain: string) => {
    claim(); claim();
    await shows(id, code, tech, plain);
  };
  /** Builds N-1, which asks the owner a question and is put on hold. */
  const ask = () => {
    const job = claim()!;
    assert.equal(job.payload.task.id, 'N-1');
    finishWork(s.app.engine, machine.machine_id, job.id, { result: { outcome: 'needs_you', files_changed: [], question: 'Which one?' } });
  };
  return { s, add, after, claim, put, shows, says, ask };
}

/** N-3 after N-2 after N-1. */
async function chain(t: TestContext) {
  const w = await world(t);
  w.add(2, 3);
  w.after('N-2', 'N-1');
  w.after('N-3', 'N-2');
  return w;
}

test('two levels down the chain says it waits for the owner, and an answer ends that', async (t) => {
  const w = await chain(t);
  w.ask();
  await w.says('N-3', 'waiting_deps_owner', 'waiting for N-2; further down on hold for the owner: N-1', FURTHER);
  await w.shows('N-2', 'waiting_deps_owner', 'waiting for N-1; on hold for the owner: N-1', DIRECT);

  const [question] = (await w.s.call('GET', '/api/questions')).json.questions;
  const choice = question.choices.find((c: { label: string }) => !c.label.startsWith('Drop')).label;
  const answered = await w.s.call('POST', `/api/questions/${question.id}/answer`, { choice });
  assert.equal(answered.status, 200, JSON.stringify(answered.json));
  await w.says('N-3', 'waiting_deps', 'waiting for N-2', TODAY);
  await w.shows('N-2', 'waiting_deps', 'waiting for N-1', TODAY);
});

test('three levels down the chain says the same', async (t) => {
  const w = await chain(t);
  w.add(4);
  w.after('N-4', 'N-3');
  w.put('N-1', 'held', 'held');
  await w.says('N-4', 'waiting_deps_owner', 'waiting for N-3; further down on hold for the owner: N-1', FURTHER);
  await w.shows('N-3', 'waiting_deps_owner', 'waiting for N-2; further down on hold for the owner: N-1', FURTHER);
  await w.shows('N-2', 'waiting_deps_owner', 'waiting for N-1; on hold for the owner: N-1', DIRECT);
});

test('several found further down, and several direct earlier tasks, are counted', async (t) => {
  const w = await chain(t);
  w.add(4, 5);
  w.after('N-2', 'N-4');
  w.put('N-1', 'held', 'held');
  w.put('N-4', 'held', 'held_stopped');
  await w.says('N-3', 'waiting_deps_owner', 'waiting for N-2; further down on hold for the owner: N-1, N-4',
    'Waiting for an earlier task. It cannot be finished before 2 other tasks, which wait for you.');
  w.after('N-3', 'N-5');
  await w.says('N-3', 'waiting_deps_owner', 'waiting for N-2, N-5; further down on hold for the owner: N-1, N-4',
    'Waiting for 2 earlier tasks. Not all of them can be finished before 2 other tasks, which wait for you.');
  w.put('N-4', 'held', 'split_waiting');
  await w.says('N-3', 'waiting_deps_owner', 'waiting for N-2, N-5; further down on hold for the owner: N-1',
    'Waiting for 2 earlier tasks. Not all of them can be finished before "Read the battery", which waits for you.');
});

test('a direct earlier task that waits for the owner is named alone', async (t) => {
  const w = await chain(t);
  w.add(4);
  w.after('N-3', 'N-4');
  w.put('N-1', 'held', 'held');
  w.put('N-4', 'held', 'held_for_ok');
  await w.says('N-3', 'waiting_deps_owner', 'waiting for N-2, N-4; on hold for the owner: N-4', 'Waiting for 2 earlier tasks. "Task 4" waits for you.');
});

for (const stage of ['merged', 'dropped']) {
  test(`a ${stage} task in the middle ends the chain`, async (t) => {
    const w = await chain(t);
    w.add(4);
    w.after('N-4', 'N-3');
    w.put('N-1', 'held', 'held');
    w.put('N-2', stage);
    // N-3 no longer waits for anything through N-2, so N-4 only waits for N-3.
    await w.says('N-4', 'waiting_deps', 'waiting for N-3', TODAY);
  });
}

test('a circle of dependencies ends and never names the task itself', async (t) => {
  const w = await chain(t);
  w.after('N-2', 'N-3');
  w.put('N-1', 'held', 'held');
  await w.says('N-3', 'waiting_deps_owner', 'waiting for N-2; further down on hold for the owner: N-1', FURTHER);

  w.put('N-1', 'building');
  await w.says('N-3', 'waiting_deps', 'waiting for N-2', TODAY);

  // A task that itself waits for the owner, reached again through the circle.
  w.put('N-3', 'held', 'held');
  assert.deepEqual(depsWait(w.s.db, 'N-3'), { code: 'waiting_deps', params: { deps: 'N-2', count: 1 } });
});

for (const [name, stage, cause, kept] of [
  ['whose shaping was given up', 'triage', 'triage_stopped', false],
  ['whose shaping failed on the computer', 'triage', 'triage_machine_stopped', false],
  ['whose split was given up', 'held', 'split_machine_stopped', false],
  ['the owner keeps in triage', 'triage', undefined, true],
  ['the owner keeps while ready', 'ready', undefined, true],
] as const) {
  test(`an earlier task ${name} waits for the owner, directly and further down`, async (t) => {
    const w = await chain(t);
    if (stage === 'triage' && !kept) {
      // The product manager's job for N-1 starts first, so that no later claim starts one and ends the wait put here.
      w.put('N-1', stage);
      w.claim();
    }
    w.put('N-1', stage, cause, kept);
    await w.says('N-2', 'waiting_deps_owner', 'waiting for N-1; on hold for the owner: N-1', DIRECT);
    await w.shows('N-3', 'waiting_deps_owner', 'waiting for N-2; further down on hold for the owner: N-1', FURTHER);
  });
}

for (const [name, stage, cause, kept] of [
  ['the owner keeps while it is being built', 'building', undefined, true],
  ['that waits for its split', 'held', 'split_waiting', false],
] as const) {
  test(`an earlier task ${name} gives the usual wait`, async (t) => {
    const w = await chain(t);
    w.put('N-1', stage, cause, kept);
    await w.says('N-2', 'waiting_deps', 'waiting for N-1', TODAY);
    await w.shows('N-3', 'waiting_deps', 'waiting for N-2', TODAY);
  });
}

test('the plain texts further down, with and without a title, hold no id', () => {
  const plain = (params: Record<string, string | number>) => words('waiting_deps_owner', { deps: 'N-2', owner: 'N-1', further: 1, ...params }).plain;
  assert.equal(plain({ count: 1, n: 1, title: 'Read the battery' }), FURTHER);
  assert.equal(plain({ count: 1, n: 2, title: 'Read the battery' }), 'Waiting for an earlier task. It cannot be finished before 2 other tasks, which wait for you.');
  assert.equal(plain({ count: 3, n: 1, title: 'Read the battery' }), 'Waiting for 3 earlier tasks. Not all of them can be finished before "Read the battery", which waits for you.');
  assert.equal(plain({ count: 3, n: 2, title: 'Read the battery' }), 'Waiting for 3 earlier tasks. Not all of them can be finished before 2 other tasks, which wait for you.');
  assert.equal(plain({ count: 1, n: 1 }), 'Waiting for an earlier task. It cannot be finished before another task, which waits for you.');
  assert.equal(plain({ count: 3, n: 1 }), 'Waiting for 3 earlier tasks. Not all of them can be finished before another task, which waits for you.');
  for (const count of [1, 3]) for (const n of [1, 2]) for (const title of ['', 'Read the battery']) {
    assert.doesNotMatch(plain({ count, n, title }), /N-\d/);
  }
});
