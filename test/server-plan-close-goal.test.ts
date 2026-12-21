// A goal can be marked done or dropped, each with Undo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { words } from '../shared/words.ts';
import { joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

async function start(t: any) {
  const s = setup();
  t.after(() => s.close());
  seedProject(s.db, joinMachine(s.db).machine_id);
  await s.login();
  const a = await s.call('POST', '/api/goals', { title: 'First goal' });
  const b = await s.call('POST', '/api/goals', { title: 'Second goal' });
  const c = await s.call('POST', '/api/goals', { title: 'Third goal' });
  const titles = async () => (await s.call('GET', '/api/plan')).json.goals.map((g: { title: string }) => g.title);
  return { s, ids: [a.json.id, b.json.id, c.json.id], titles };
}

for (const [state, code] of [['done', 'goal_finished'], ['dropped', 'goal_dropped']] as const) {
  test(`a goal marked ${state} leaves the plan and Undo puts it back in place`, async (t) => {
    const { s, ids, titles } = await start(t);
    const before = await titles();
    const r = await s.call('PATCH', `/api/goals/${ids[1]}`, { state });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.note, words(code, { id: ids[1] }));
    assert.equal(r.json.note.plain, state === 'done' ? 'Goal marked done.' : 'Goal dropped.');
    assert.ok(r.json.changeId);
    assert.deepEqual(await titles(), ['First goal', 'Third goal']);
    const again = await s.call('PATCH', `/api/goals/${ids[1]}`, { state });
    assert.equal(again.status, 404);
    assert.equal(again.json.code ?? again.json.error?.code, 'plan_no_goal');
    assert.deepEqual(await titles(), ['First goal', 'Third goal']);
    const u = await s.call('POST', `/api/undo/${r.json.changeId}`);
    assert.equal(u.status, 200);
    assert.deepEqual(await titles(), before);
  });
}

test('rename still works and a body with an unknown state and no title is refused', async (t) => {
  const { s, ids, titles } = await start(t);
  const r = await s.call('PATCH', `/api/goals/${ids[0]}`, { title: 'Renamed' });
  assert.equal(r.json.note.code, 'goal_renamed');
  assert.equal((await titles())[0], 'Renamed');
  const bad = await s.call('PATCH', `/api/goals/${ids[0]}`, { state: 'open' });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code ?? bad.json.error?.code, 'plan_goal_no_title');
});
