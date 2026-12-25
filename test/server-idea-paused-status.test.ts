// An idea's task of a paused project is still shaped, so its detail and Ask say what Plan says, not that the loop is
// stopped. Every other task keeps the loop's reason.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { setPhase } from '../server/engine/apply.ts';
import { finishWork } from '../server/engine/report.ts';
import { PAUSED_SHAPINGS_MAX } from '../server/engine/triage.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const MIN = 60_000;
const LATER = "The task is built once this project's loop runs.";
const SHAPING = `The product manager is shaping it. ${LATER}`;
const STOPPED = 'Stopped by you. Start it when you want it to go on.';

/** A project that is set up, its loop stopped, with a product manager. N-1 is merged. */
async function world(t: TestContext) {
  const c = clock();
  const s = setup({ app: { now: () => c.now } });
  t.after(s.close);
  await s.login();
  const ctx = makeCtx(s.db, c);
  const machine = joinMachine(s.db).machine_id;
  seedProject(s.db, machine);
  s.db.exec("UPDATE projects SET setup_state='ready'");
  s.db.exec("UPDATE tasks SET stage='merged' WHERE id='N-1'");
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('v1','claude-code','Claude Code',?)").run(T0);
  s.db.exec("INSERT INTO people (id, project_id, template, name, provider_id) VALUES ('pm1','p1','pm','Product manager','v1')");
  const loop = (state: string) => s.db.prepare("UPDATE loops SET state=?, state_reason_code='loop_stopped_owner', state_reason_tech='stopped by the owner', state_reason_plain=?").run(state, STOPPED);
  loop('stopped');
  c.tick(5000);
  const claim = () => claimWork(ctx, machine, { free_engineer_slots: 1, free_test_slots: 1 });
  const send = async () => {
    c.tick();
    const r = await s.call('POST', '/api/ideas', { text: 'Export the notes', project: 'N' });
    assert.equal(r.status, 201);
    const id = r.json.id as string;
    return { id, taskId: one<{ id: string }>(s.db, 'SELECT id FROM tasks WHERE source_ref=?', id).id };
  };
  const line = async (id: string) => (await s.call('GET', '/api/plan')).json.ideas.find((i: any) => i.id === id).status as { tech: string; plain: string };
  const detail = async (id: string) => (await s.call('GET', `/api/tasks/${id}`)).json.status as { tech: string; plain: string };
  const groups = async () => (await s.call('GET', '/api/ask?q=waiting&since=0')).json.groups as { text: { tech: string; plain: string }; count: number; tasks: { id: string }[] }[];
  const ask = async (id: string) => (await groups()).find((g) => g.tasks.some((x) => x.id === id))?.text;
  /** Plan's line, the task's detail and Ask give this plain sentence. */
  const allSay = async (idea: { id: string; taskId: string }, plain: string) => {
    assert.equal((await line(idea.id)).plain, plain);
    assert.equal((await detail(idea.taskId)).plain, plain);
    assert.equal((await ask(idea.taskId))?.plain, plain);
  };
  return { ...s, c, ctx, machine, loop, claim, send, line, detail, groups, ask, allSay };
}

test('(1) Plan, the detail and Ask give one sentence for a stopped and a stopping loop', async (t) => {
  const w = await world(t);
  const idea = await w.send();
  for (const state of ['stopped', 'stopping']) {
    w.loop(state);
    await w.allSay(idea, SHAPING);
  }
});

test('(2) past the day\'s limit all three say so', async (t) => {
  const w = await world(t);
  const ideas = [];
  for (let i = 0; i <= PAUSED_SHAPINGS_MAX; i++) ideas.push(await w.send());
  const last = ideas.at(-1)!;
  await w.allSay(last, words('idea_shape_tomorrow', { id: last.id, taskId: last.taskId, max: PAUSED_SHAPINGS_MAX }).plain);
  await w.allSay(ideas[0]!, SHAPING);
});

test('(3) with the computer away all three name it', async (t) => {
  const w = await world(t);
  const idea = await w.send();
  w.db.prepare("UPDATE machines SET state='asleep', last_seen_at=?").run(T0);
  const plain = (await w.line(idea.id)).plain;
  assert.match(plain, /Laptop/);
  await w.allSay(idea, plain);
});

test('(4) while the product manager has the job, the detail says it is being shaped', async (t) => {
  const w = await world(t);
  const idea = await w.send();
  assert.equal(w.claim()!.payload.kind, 'role');
  assert.equal((await w.detail(idea.taskId)).plain, words('status_triage').plain);
  assert.equal(await w.ask(idea.taskId), undefined);
});

test('(5) a recorded stop of the shaping keeps its own words', async (t) => {
  const w = await world(t);
  const idea = await w.send();
  const params = { n: 3, why: 'no checks', reason: 'It gave no checks.' };
  setPhase(w.db, { id: idea.taskId, project_id: 'p1' }, { phase: 'waiting_start', cause: { code: 'triage_stopped', params } }, w.c.now);
  await w.allSay(idea, words('triage_stopped', params).plain);
});

test('(6) a usage limit on the product manager\'s provider is named by all three', async (t) => {
  const w = await world(t);
  await w.send();
  const job = w.claim()!;
  finishWork(w.ctx, w.machine, job.id, { result: { outcome: 'limit', limit: { window: 'five_hour', resets_at: T0 + 90 * MIN, tech: 'five_hour limit' }, detail: 'limit' } });
  const idea = await w.send();
  await w.allSay(idea, `The product manager shapes it when the AI plan's usage limit resets at 11:30. ${LATER}`);
});

test('(7) a tester\'s finding, and an idea of a loop never started, keep the loop\'s reason', async (t) => {
  const w = await world(t);
  addTask(w.db, 'N-9', 9, { stage: 'triage' });
  w.db.exec("UPDATE tasks SET source='tester' WHERE id='N-9'");
  setPhase(w.db, { id: 'N-9', project_id: 'p1' }, { phase: 'waiting_start', cause: { code: 'waiting_pm', params: {} } }, w.c.now);
  assert.equal((await w.detail('N-9')).plain, STOPPED);
  assert.equal((await w.ask('N-9'))?.plain, STOPPED);
  const idea = await w.send();
  w.loop('setting_up');
  const reason = (await w.detail('N-9')).plain;
  assert.notEqual(reason, SHAPING);
  assert.equal((await w.detail(idea.taskId)).plain, reason);
  assert.equal((await w.ask(idea.taskId))?.plain, reason);
});

test('(8) an idea\'s task the owner keeps says that', async (t) => {
  const w = await world(t);
  const idea = await w.send();
  w.db.prepare('UPDATE tasks SET assignee_owner=1 WHERE id=?').run(idea.taskId);
  await w.allSay(idea, words('assign_owner').plain);
});

test('(9) two waiting ideas of one paused project are one group in Ask', async (t) => {
  const w = await world(t);
  const a = await w.send(), b = await w.send();
  const groups = await w.groups();
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.count, 2);
  assert.deepEqual(groups[0]!.tasks.map((x) => x.id), [a.taskId, b.taskId]);
  assert.equal(groups[0]!.text.plain, SHAPING);
});

test('(10) once the loop runs, the detail and Ask give the recorded wait', async (t) => {
  const w = await world(t);
  const idea = await w.send();
  w.loop('running');
  const wait = words('waiting_pm');
  assert.deepEqual(await w.detail(idea.taskId), { tech: wait.tech, plain: wait.plain });
  assert.deepEqual(await w.ask(idea.taskId), { tech: wait.tech, plain: wait.plain });
});
