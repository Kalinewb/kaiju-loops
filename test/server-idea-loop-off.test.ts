// An idea for a project whose loop was never started is saved, but nobody shapes it: the answer and Plan say that it waits
// and why. A paused loop's idea is shaped all the same, and they say that instead. Undo tells both screens.
import test from 'node:test';
import assert from 'node:assert/strict';
import { IDEA_WAIT_CODES, words } from '../shared/words.ts';
import { seedProject, joinMachine, T0 } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const SAVED_WAITING = 'Saved. The product manager shapes it once this project\'s loop is running.';
const SHAPE_WAITING = 'The product manager shapes it once this project\'s loop is running.';
const PAUSE = { tech: 'paused: the plan is nearly used up', plain: 'Paused: the AI plan is nearly used up.' };
const PAUSED_SAVED = 'Saved. The product manager is shaping it. The task is built once this project\'s loop runs.';
const PAUSED_SHAPE = 'The product manager is shaping it. The task is built once this project\'s loop runs.';

const LOOPS = {
  'a project with no loop': { sql: 'DELETE FROM loops', why: words('loop_setting_up') },
};
/** Loops that ran once, so their project's setup is finished. */
const PAUSED = {
  'a stopped loop': "UPDATE loops SET state='stopped', state_reason_code='loop_stopped_owner', state_reason_tech=NULL, state_reason_plain=NULL",
  'a paused loop with a recorded reason': `UPDATE loops SET state='stopped', state_reason_code='loop_stopped_limit', state_reason_tech='${PAUSE.tech}', state_reason_plain='${PAUSE.plain}'`,
};

async function world(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  seedProject(s.db, joinMachine(s.db).machine_id);
  s.db.prepare("INSERT INTO ideas (id, project_id, text, created_at) VALUES ('i1','p1','Show the battery',?)").run(T0);
  const seen: unknown[] = [];
  s.hub.publish = ((m: unknown) => { seen.push(m); }) as typeof s.hub.publish;
  const send = () => s.call('POST', '/api/ideas', { text: 'Export', project: 'N' });
  const shape = () => s.call('POST', '/api/ideas/i1/shape', {});
  const status = async (id: string) => (await s.call('GET', '/api/plan')).json.ideas.find((i: any) => i.id === id).status;
  return { ...s, seen, send, shape, status };
}

for (const [what, { sql, why }] of Object.entries(LOOPS)) {
  test(`a sent idea for ${what} says that it waits and why, in both wordings`, async (t) => {
    const w = await world(t);
    w.db.exec(sql);
    const r = await w.send();
    assert.equal(r.status, 201);
    assert.equal(r.json.note.code, 'idea_saved_waiting');
    assert.equal(r.json.note.plain, `${SAVED_WAITING} ${why.plain}`);
    assert.equal(r.json.note.tech, `${words('idea_saved_waiting', { id: r.json.id, taskId: 'N-2' }).tech}. ${why.tech}`);
    assert.equal(w.db.prepare("SELECT stage FROM tasks WHERE id='N-2'").get()!.stage, 'triage');
  });

  test(`"Shape it" for ${what} says that it waits and why, and so does Plan until the loop runs`, async (t) => {
    const w = await world(t);
    w.db.exec(sql);
    const r = await w.shape();
    assert.equal(r.status, 200);
    assert.equal(r.json.note.code, 'idea_shape_waiting');
    assert.equal(r.json.note.plain, `${SHAPE_WAITING} ${why.plain}`);
    assert.equal(r.json.note.tech, `${words('idea_shape_waiting', { id: 'i1', taskId: 'N-2' }).tech}. ${why.tech}`);
    assert.deepEqual(await w.status('i1'), { tech: r.json.note.tech, plain: r.json.note.plain });
    w.db.exec("DELETE FROM loops; INSERT INTO loops (project_id, state) VALUES ('p1','running')");
    assert.deepEqual(await w.status('i1'), { tech: 'shaping · triage: N-2', plain: 'Waiting for the product manager to shape it. It joins the queue once it has its checks.' });
  });
}

for (const [what, sql] of Object.entries(PAUSED)) {
  test(`a sent idea and "Shape it" for ${what} say that it is being shaped, and so does Plan`, async (t) => {
    const w = await world(t);
    w.db.exec(`UPDATE projects SET setup_state='ready'; ${sql}`);
    const sent = await w.send();
    assert.equal(sent.status, 201);
    assert.equal(sent.json.note.code, 'idea_saved_paused');
    assert.equal(sent.json.note.plain, PAUSED_SAVED);
    assert.equal(sent.json.note.tech, words('idea_saved_paused', { id: sent.json.id, taskId: 'N-2' }).tech);
    assert.equal(w.db.prepare("SELECT stage FROM tasks WHERE id='N-2'").get()!.stage, 'triage');
    const r = await w.shape();
    assert.equal(r.status, 200);
    assert.equal(r.json.note.code, 'idea_shape_paused');
    assert.equal(r.json.note.plain, PAUSED_SHAPE);
    assert.equal(r.json.note.tech, words('idea_shape_paused', { id: 'i1', taskId: 'N-3' }).tech);
    assert.deepEqual(await w.status('i1'), { tech: r.json.note.tech, plain: r.json.note.plain });
    w.db.exec("UPDATE loops SET state='running'");
    assert.deepEqual(await w.status('i1'), { tech: 'shaping · triage: N-3', plain: 'Waiting for the product manager to shape it. It joins the queue once it has its checks.' });
  });
}

test('with a running loop both answers are as they were', async (t) => {
  const w = await world(t);
  const sent = await w.send();
  assert.deepEqual(sent.json.note, words('idea_saved_shaping', { id: sent.json.id, taskId: 'N-2' }));
  const shaped = await w.shape();
  assert.deepEqual(shaped.json.note, words('idea_shaping', { id: 'i1', taskId: 'N-3' }));
});

for (const [table, act] of [['idea_sent', 'send'], ['idea_shape', 'shape']] as const) {
  test(`Undo of ${table} tells Plan and the tasks, and so does undoing that`, async (t) => {
    const w = await world(t);
    const done = await w[act]();
    w.seen.length = 0;
    const undone = await w.call('POST', `/api/undo/${done.headers.get('x-change-id')}`);
    assert.equal(undone.status, 200);
    assert.deepEqual(w.seen, [{ topic: 'plan' }, { topic: 'tasks' }]);
    w.seen.length = 0;
    assert.equal((await w.call('POST', `/api/undo/${undone.json.changeId}`)).status, 200);
    assert.deepEqual(w.seen, [{ topic: 'plan' }, { topic: 'tasks' }]);
  });
}

test('the two waiting codes have both wordings', () => {
  assert.equal(words('idea_saved_waiting').plain, SAVED_WAITING);
  assert.equal(words('idea_shape_waiting').plain, SHAPE_WAITING);
  for (const code of IDEA_WAIT_CODES) assert.ok(words(code, { id: 'i1', taskId: 'N-2' }).tech.includes('N-2'));
});
