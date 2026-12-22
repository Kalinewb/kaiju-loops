// An idea for a project whose computer is asleep is saved, but nobody shapes it until the computer is back: the answer
// and Plan say so and name the computer. Plan also says why the shaping of an idea stopped or has to wait.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setPhase } from '../server/engine/apply.ts';
import { localTime } from '../server/engine/claim.ts';
import { words } from '../shared/words.ts';
import type { WordCode, WordParams } from '../shared/words.ts';
import { joinMachine, seedProject, T0 } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const TODAY = 'Waiting for the product manager to shape it. It joins the queue once it has its checks.';
const AWAY = 'The product manager shapes the idea when it is back.';

async function world(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  const machine = joinMachine(s.db).machine_id;
  seedProject(s.db, machine);
  s.db.prepare("INSERT INTO ideas (id, project_id, text, created_at) VALUES ('i1','p1','Show the battery',?)").run(T0);
  const send = () => s.call('POST', '/api/ideas', { text: 'Export', project: 'N' });
  const shape = () => s.call('POST', '/api/ideas/i1/shape', {});
  const status = async (id: string) => (await s.call('GET', '/api/plan')).json.ideas.find((i: any) => i.id === id).status;
  const computer = (state: string, seen: number | null = T0) => s.db.prepare('UPDATE machines SET state=?, last_seen_at=? WHERE id=?').run(state, seen, machine);
  const wait = (taskId: string, code: WordCode | null, params: WordParams = {}) => {
    s.db.prepare('DELETE FROM phases WHERE task_id=?').run(taskId);
    if (code) setPhase(s.db, { id: taskId, project_id: 'p1' }, { phase: 'waiting_start', cause: { code, params } }, T0);
  };
  return { ...s, send, shape, status, computer, wait };
}

/** "since HH:MM" as the server words the last time the computer answered. */
const since = () => localTime(T0, Date.now());

test('with a running loop and the computer asleep, a sent idea names the computer and the time, and is still made', async (t) => {
  const w = await world(t);
  w.computer('asleep');
  const r = await w.send();
  assert.equal(r.status, 201);
  assert.equal(r.json.note.code, 'idea_saved_away');
  assert.equal(r.json.note.plain, `Saved. The computer "Laptop" has not answered since ${since()}. ${AWAY}`);
  assert.equal(r.json.note.tech, `idea ${r.json.id} saved and waiting as N-2 (triage): machine asleep since ${since()}`);
  assert.equal(w.db.prepare('SELECT state FROM ideas WHERE id=?').get(r.json.id)!.state, 'shaping');
  assert.equal(w.db.prepare("SELECT stage FROM tasks WHERE id='N-2'").get()!.stage, 'triage');
});

test('"Shape it" and the line on Plan name the computer and the time, in both wordings', async (t) => {
  const w = await world(t);
  w.computer('asleep');
  const r = await w.shape();
  assert.equal(r.status, 200);
  assert.equal(r.json.note.code, 'idea_shape_away');
  assert.equal(r.json.note.plain, `The computer "Laptop" has not answered since ${since()}. ${AWAY}`);
  assert.equal(r.json.note.tech, `idea i1 waiting as N-2 (triage): machine asleep since ${since()}`);
  assert.equal(w.db.prepare("SELECT stage FROM tasks WHERE id='N-2'").get()!.stage, 'triage');
  assert.deepEqual(await w.status('i1'), { tech: r.json.note.tech, plain: r.json.note.plain });
});

test('after the computer answers again all three say what they said before', async (t) => {
  const w = await world(t);
  w.computer('asleep');
  await w.shape();
  w.computer('ready');
  assert.deepEqual(await w.status('i1'), { tech: 'shaping · triage: N-2', plain: TODAY });
  const sent = await w.send();
  assert.deepEqual(sent.json.note, words('idea_saved_shaping', { id: sent.json.id, taskId: 'N-3' }));
  w.db.prepare("INSERT INTO ideas (id, project_id, text, created_at) VALUES ('i2','p1','Sync',?)").run(T0);
  const shaped = await w.call('POST', '/api/ideas/i2/shape', {});
  assert.deepEqual(shaped.json.note, words('idea_shaping', { id: 'i2', taskId: 'N-4' }));
});

test('a stopped loop on an asleep computer says that the loop is stopped', async (t) => {
  const w = await world(t);
  w.computer('asleep');
  w.db.exec("UPDATE loops SET state='stopped', state_reason_code='loop_stopped_owner', state_reason_tech=NULL, state_reason_plain=NULL");
  const why = words('loop_stopped_owner');
  const sent = await w.send();
  assert.equal(sent.json.note.code, 'idea_saved_waiting');
  assert.ok(sent.json.note.plain.endsWith(why.plain));
  const shaped = await w.shape();
  assert.equal(shaped.json.note.code, 'idea_shape_waiting');
  assert.deepEqual(await w.status('i1'), { tech: shaped.json.note.tech, plain: shaped.json.note.plain });
  assert.ok(shaped.json.note.plain.endsWith(why.plain));
});

test('an offline computer changes nothing', async (t) => {
  const w = await world(t);
  w.computer('offline');
  const sent = await w.send();
  assert.equal(sent.json.note.code, 'idea_saved_shaping');
  const shaped = await w.shape();
  assert.equal(shaped.json.note.code, 'idea_shaping');
  assert.deepEqual(await w.status('i1'), { tech: 'shaping · triage: N-3', plain: TODAY });
});

const RECORDED: [string, WordCode, WordParams][] = [
  ['too many refused answers', 'triage_stopped', { n: 3, why: 'no checks', reason: 'The answer had no checks.' }],
  ['a computer that could not run the product manager', 'triage_machine_stopped', { n: 3, last: 'no sandbox' }],
  ['a refused answer that is asked again', 'waiting_triage', { n: 1, max: 3, why: 'no checks', reason: 'The answer had no checks.' }],
  ['a limit', 'waiting_limit', { window: 'week', until: '14:00' }],
];
for (const [what, code, params] of RECORDED) {
  test(`Plan gives the recorded words for ${what}`, async (t) => {
    const w = await world(t);
    await w.shape();
    w.wait('N-2', code, params);
    const said = words(code, params);
    assert.deepEqual(await w.status('i1'), { tech: `shaping · triage: N-2 · ${said.tech}`, plain: said.plain });
  });
}

test('with waiting_pm or no recorded cause Plan says today\'s line', async (t) => {
  const w = await world(t);
  await w.shape();
  assert.deepEqual(await w.status('i1'), { tech: 'shaping · triage: N-2', plain: TODAY });
  w.wait('N-2', null);
  assert.deepEqual(await w.status('i1'), { tech: 'shaping · triage: N-2', plain: TODAY });
});

test('shaping that has stopped is not said to go on when the computer is back', async (t) => {
  const w = await world(t);
  await w.shape();
  w.wait('N-2', 'triage_machine_stopped', { n: 3 });
  w.computer('asleep');
  assert.equal((await w.status('i1')).plain, words('triage_machine_stopped', { n: 3 }).plain);
});

test('another project\'s computer that is away changes nothing', async (t) => {
  const w = await world(t);
  const other = joinMachine(w.db, 'Tower').machine_id;
  w.db.prepare("INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('p2','K','Kaiju',?,?)").run(other, T0);
  w.db.exec("INSERT INTO loops (project_id, state) VALUES ('p2','running')");
  w.db.prepare("UPDATE machines SET state='asleep', last_seen_at=? WHERE id=?").run(T0, other);
  const sent = await w.send();
  assert.equal(sent.json.note.code, 'idea_saved_shaping');
  const shaped = await w.shape();
  assert.equal(shaped.json.note.code, 'idea_shaping');
  assert.deepEqual(await w.status('i1'), { tech: 'shaping · triage: N-3', plain: TODAY });
});

test('the away words read well without a name and without a time', () => {
  for (const [code, start] of [['idea_saved_away', 'Saved. '], ['idea_shape_away', '']] as const) {
    assert.equal(words(code).plain, `${start}The computer has not answered. ${AWAY}`);
  }
});
