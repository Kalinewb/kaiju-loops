// A task being shaped says its true reason in its detail, the same as Ask; and Now's idle line names a computer that is
// away when only started work waits for it.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { words } from '../shared/words.ts';
import type { WordCode, WordParams } from '../shared/words.ts';
import { addTask, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const AWAY = /Waits for the computer "Laptop"/;

async function start(t: TestContext) {
  const c = clock();
  const s = setup({ app: { now: () => c.now } });
  t.after(s.close);
  await s.login();
  const laptop = joinMachine(s.db);
  seedProject(s.db, laptop.machine_id);
  s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  addTask(s.db, 'N-2', 2, { stage: 'triage', title: 'Show the battery', checks: [], files: [] });
  c.tick(5000);
  const machine = (state: string, id = laptop.machine_id) => s.db.prepare('UPDATE machines SET state=?, last_seen_at=? WHERE id=?').run(state, c.now, id);
  machine('ready');
  const phase = (task: string, code: WordCode, params: WordParams = {}) => {
    const w = words(code, params);
    s.db.prepare('UPDATE phases SET ended_at=? WHERE task_id=? AND ended_at IS NULL').run(c.now, task);
    s.db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_tech, cause_plain, started_at) VALUES (?,?,(SELECT project_id FROM tasks WHERE id=?),'waiting_start',?,?,?,?)")
      .run(`ph-${task}-${code}-${c.tick()}`, task, task, code, w.tech, w.plain, c.now);
    return { tech: w.tech, plain: w.plain };
  };
  const detail = async (id = 'N-2') => (await s.call('GET', `/api/tasks/${id}`)).json.status as { tech: string; plain: string };
  const ask = async (id = 'N-2') => (await s.call('GET', '/api/ask?q=waiting&since=0')).json.groups.find((g: any) => g.tasks.some((x: any) => x.id === id))?.text;
  const idle = async () => (await s.call('GET', '/api/now?since=0')).json.figures.idle as { tech: string; plain: string };
  return { ...s, c, laptop, machine, phase, detail, ask, idle };
}

const said = (code: WordCode, params: WordParams = {}) => { const w = words(code, params); return { tech: w.tech, plain: w.plain }; };

test('a new task in triage says it waits for the product manager, never that an answer could not be used', async (t) => {
  const s = await start(t);
  const none = await s.detail();
  s.phase('N-2', 'waiting_pm');
  for (const got of [none, await s.detail()]) {
    assert.deepEqual(got, said('waiting_pm'));
    assert.doesNotMatch(got.plain, /could not be used/);
  }
});

for (const [code, params] of [
  ['waiting_triage', { n: 1, max: 3, why: 'no checks', reason: 'It gave no checks.' }],
  ['triage_stopped', { n: 3, why: 'no checks', reason: 'It gave no checks.' }],
  ['triage_machine_stopped', { n: 3, last: 'disk full' }],
  ['waiting_limit', { window: 'five_hour', until: '14:00' }],
] as const) {
  test(`a recorded ${code} is what the detail says, the same as Ask`, async (t) => {
    const s = await start(t);
    const w = s.phase('N-2', code, params);
    assert.deepEqual(await s.detail(), w);
    assert.deepEqual(await s.ask(), w);
  });
}

for (const [name, sql] of [
  ['stopped', "UPDATE loops SET state='stopped'"],
  ['paused with a recorded reason', "UPDATE loops SET state='stopped', state_reason_code='loop_stopped_limit', state_reason_tech='stopped: provider limit', state_reason_plain='Stopped: the limit is used up.'"],
  ['stopping', "UPDATE loops SET state='stopping'"],
  ['not set up', "UPDATE loops SET state='setting_up'; UPDATE projects SET setup_state='setting_up'"],
] as const) {
  test(`with the loop ${name}, the detail gives the loop's reason, the same as Ask`, async (t) => {
    const s = await start(t);
    s.db.exec(sql);
    const before = await s.detail();
    assert.notEqual(before.plain, words('waiting_pm').plain);
    assert.doesNotMatch(before.plain, /could not be used/);
    s.phase('N-2', 'waiting_pm');
    assert.deepEqual(await s.detail(), before);
    assert.deepEqual(await s.ask(), before);
  });
}

test('with the computer asleep and the loop running, the detail and Ask say the same', async (t) => {
  const s = await start(t);
  s.phase('N-2', 'waiting_pm');
  s.machine('asleep');
  const got = await s.detail();
  assert.match(got.plain, AWAY);
  assert.deepEqual(await s.ask(), got);
});

test('while the product manager has the job the detail says so, and no longer once the job was lost', async (t) => {
  const s = await start(t);
  const ctx = makeCtx(s.db, s.c);
  assert.ok(claimWork(ctx, s.laptop.machine_id, { free_engineer_slots: 1, free_test_slots: 1 }), 'a triage job was handed out');
  assert.deepEqual(await s.detail(), said('status_triage'));
  s.c.tick(ctx.leaseMs + 1000);
  assert.equal(expireLeases(ctx).length, 1);
  s.machine('ready');
  assert.deepEqual(await s.detail(), said('waiting_pm'));
});

test('a task in triage that the owner keeps says so', async (t) => {
  const s = await start(t);
  s.db.prepare("UPDATE tasks SET assignee_owner=1 WHERE id='N-2'").run();
  s.machine('asleep');
  assert.deepEqual(await s.detail(), said('assign_owner'));
});

for (const [stage, code] of [['tests', 'waiting_tests'], ['review', 'waiting_review']] as const) {
  for (const loop of ['running', 'stopping']) {
    test(`the idle line of a ${loop} loop names the computer when the only open work waits for its ${stage}`, async (t) => {
      const s = await start(t);
      s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-2'").run();
      s.db.prepare('UPDATE loops SET state=?').run(loop);
      const stopping = said('loop_stopping'), wait = said('waiting_tests');
      const usual = loop === 'running' ? wait : { tech: `${stopping.tech} · ${wait.tech}`, plain: `${stopping.plain} ${wait.plain}` };
      addTask(s.db, 'N-3', 3, { stage });
      s.phase('N-3', code);
      s.machine('asleep');
      assert.match((await s.idle()).plain, AWAY);

      // One more started task, on a computer that answers.
      const desk = joinMachine(s.db, 'Desk').machine_id;
      s.machine('ready', desk);
      s.db.prepare("INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('p2','D','Desk work',?,0)").run(desk);
      s.db.prepare("INSERT INTO loops (project_id, state, engineers_max) VALUES ('p2',?,1)").run(loop);
      addTask(s.db, 'D-1', 4, { stage: 'tests' });
      s.db.prepare("UPDATE tasks SET project_id='p2' WHERE id='D-1'").run();
      s.phase('D-1', 'waiting_tests');
      assert.deepEqual(await s.idle(), usual);
    });
  }
}

test('a ready task still comes first on the idle line', async (t) => {
  const s = await start(t);
  addTask(s.db, 'N-3', 3, { stage: 'tests' });
  s.phase('N-3', 'waiting_tests');
  addTask(s.db, 'N-4', 4);
  s.machine('asleep');
  const desk = joinMachine(s.db, 'Desk').machine_id;
  s.machine('ready', desk);
  s.db.prepare("INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('p2','D','Desk work',?,0)").run(desk);
  s.db.prepare("INSERT INTO loops (project_id, state, engineers_max) VALUES ('p2','running',1)").run();
  addTask(s.db, 'D-1', 5);
  s.db.prepare("UPDATE tasks SET project_id='p2' WHERE id='D-1'").run();
  assert.equal((await s.idle()).plain, words('waiting_start').plain);
});
