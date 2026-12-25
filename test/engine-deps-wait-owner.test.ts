// A task that waits for an earlier one says when that one waits for the owner (server/engine/open-deps.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { setPhase } from '../server/engine/apply.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { words } from '../shared/words.ts';
import { T0, addTask, all, joinMachine, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

/** A running loop where N-9 waits for N-1. More earlier tasks are added by each test. */
async function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const machine = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, machine.machine_id, { maxAttempts: 2, engineersMax: 5 });
  s.db.prepare("UPDATE tasks SET title='Read the battery' WHERE id='N-1'").run();
  addTask(s.db, 'N-9', 9, { title: 'Show the battery' });
  const dependsOn = (dep: string) => s.db.prepare("INSERT INTO task_deps (task_id, dep_id) VALUES ('N-9',?)").run(dep);
  dependsOn('N-1');
  const claim = () => claimWork(s.app.engine, machine.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  /** Puts a task on hold (or in another stage) with the given cause, as the engine records it. */
  const put = (id: string, stage: string, cause?: string) => {
    s.db.prepare('UPDATE tasks SET stage=? WHERE id=?').run(stage, id);
    if (cause) setPhase(s.db, { id, project_id: 'p1' }, { phase: 'held', cause: { code: cause, params: {} } }, T0);
  };
  const open = () => one<{ phase: string; cause_code: string; cause_tech: string; cause_plain: string }>(s.db, "SELECT * FROM phases WHERE task_id='N-9' AND ended_at IS NULL");
  const recorded = () => { const p = open(); return { phase: p.phase, code: p.cause_code, tech: p.cause_tech, plain: p.cause_plain }; };
  const why = async () => (await s.call('GET', '/api/queue')).json.tasks.find((q: { id: string }) => q.id === 'N-9').why;
  /** Builds N-1, which asks the owner a question and is put on hold. */
  const ask = () => {
    const job = claim()!;
    assert.equal(job.payload.task.id, 'N-1');
    finishWork(s.app.engine, machine.machine_id, job.id, { result: { outcome: 'needs_you', files_changed: [], question: 'Which one?' } });
  };
  /** Claims, and checks that both the recorded wait and Plan's queue say this. */
  const says = async (code: string, tech: string, plain: string) => {
    // Twice: the first claim may be taken by the product manager's job for the earlier task (triage or split).
    claim(); claim();
    assert.deepEqual(recorded(), { phase: 'waiting_deps', code, tech, plain });
    assert.deepEqual(await why(), { tech, plain });
  };
  return { s, claim, put, dependsOn, recorded, why, ask, says };
}

const OWNER_TECH = 'waiting for N-1; on hold for the owner: N-1';
const OWNER_PLAIN = 'Waiting for "Read the battery", which waits for you.';
const TODAY = 'Waiting for an earlier task to be finished first.';

test('an earlier task with a question waits for the owner, and the question that is answered ends that', async (t) => {
  const w = await world(t);
  w.ask();
  await w.says('waiting_deps_owner', OWNER_TECH, OWNER_PLAIN);

  const [question] = (await w.s.call('GET', '/api/questions')).json.questions;
  const choice = question.choices.find((c: { label: string }) => !c.label.startsWith('Drop')).label;
  const answered = await w.s.call('POST', `/api/questions/${question.id}/answer`, { choice });
  assert.equal(answered.status, 200, JSON.stringify(answered.json));
  await w.says('waiting_deps', 'waiting for N-1', TODAY);

  const count = () => all(w.s.db, "SELECT id FROM phases WHERE task_id='N-9'").length;
  const before = count();
  w.claim(); w.claim();
  assert.equal(count(), before);
});

test('an earlier task the owner stopped waits for the owner', async (t) => {
  const w = await world(t);
  const stopped = await w.s.call('POST', '/api/tasks/N-1/stop');
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
  await w.says('waiting_deps_owner', OWNER_TECH, OWNER_PLAIN);
});

test('an earlier task that waits for the OK before its merge waits for the owner', async (t) => {
  const w = await world(t);
  w.put('N-1', 'held', 'held_for_ok');
  await w.says('waiting_deps_owner', OWNER_TECH, OWNER_PLAIN);
});

for (const [name, stage, cause] of [
  ['building', 'building', undefined], ['ready', 'ready', undefined], ['in triage', 'triage', undefined], ['held for the split', 'held', 'split_waiting'],
] as const) {
  test(`an earlier task that is ${name} gives the usual wait`, async (t) => {
    const w = await world(t);
    w.put('N-1', stage, cause);
    await w.says('waiting_deps', 'waiting for N-1', TODAY);
  });
}

test('with several earlier tasks the one that waits for the owner is named, or they are counted', async (t) => {
  const w = await world(t);
  addTask(w.s.db, 'N-3', 3, { stage: 'building' });
  w.dependsOn('N-3');
  w.put('N-1', 'held', 'held');
  await w.says('waiting_deps_owner', 'waiting for N-1, N-3; on hold for the owner: N-1', 'Waiting for 2 earlier tasks. "Read the battery" waits for you.');

  addTask(w.s.db, 'N-4', 4, { stage: 'held' });
  w.dependsOn('N-4');
  await w.says('waiting_deps_owner', 'waiting for N-1, N-3, N-4; on hold for the owner: N-1', 'Waiting for 3 earlier tasks. "Read the battery" waits for you.');

  w.put('N-4', 'held', 'held_stopped');
  await w.says('waiting_deps_owner', 'waiting for N-1, N-3, N-4; on hold for the owner: N-1, N-4', 'Waiting for 3 earlier tasks. 2 of them wait for you.');
});

test('asking what is waiting shows the new plain text', async (t) => {
  const w = await world(t);
  w.ask();
  w.claim();
  const answer = (await w.s.call('GET', `/api/ask?q=waiting&since=${T0 - 3_600_000}`)).json;
  const group = answer.groups.find((g: { tasks: { id: string }[] }) => g.tasks.some((x) => x.id === 'N-9'));
  assert.equal(group.text.plain, OWNER_PLAIN);
});

test('no plain text holds an id, also without params', () => {
  assert.equal(words('waiting_deps_owner').plain, 'Waiting for an earlier task, which waits for you.');
  assert.equal(words('waiting_deps_owner', { count: 3, n: 1 }).plain, 'Waiting for 3 earlier tasks. One of them waits for you.');
  for (const params of [{}, { deps: 'N-1', owner: 'N-1', count: 1, n: 1 }, { deps: 'N-1, N-3', owner: 'N-1, N-3', count: 2, n: 2, title: 'Read the battery' }]) {
    assert.doesNotMatch(words('waiting_deps_owner', params).plain, /N-\d/);
  }
});
