// A goal marked done or dropped is listed under `closed` and can be opened again, with Undo.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { words } from '../shared/words.ts';
import { joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

async function start(t: TestContext) {
  const s = setup();
  t.after(() => s.close());
  seedProject(s.db, joinMachine(s.db).machine_id);
  s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p2','K','Kaiju','2026-01-01 00:00:00')").run();
  await s.login();
  const add = async (title: string, project?: string): Promise<string> => (await s.call('POST', '/api/goals', { title, project })).json.id;
  const close = (id: string, state: 'done' | 'dropped') => s.call('PATCH', `/api/goals/${id}`, { state });
  const reopen = (id: string) => s.call('PATCH', `/api/goals/${id}`, { state: 'open' });
  const plan = async (query = '') => (await s.call('GET', `/api/plan${query}`)).json;
  const titles = async () => (await plan()).goals.map((g: { title: string }) => g.title);
  const lines = () => (s.db.prepare('SELECT count(*) AS n FROM changes').get() as { n: number }).n;
  return { s, add, close, reopen, plan, titles, lines };
}
const code = (r: { json: any }) => r.json.code ?? r.json.error?.code;

test('the closed key is left out while no goal is closed', async (t) => {
  const { add, plan } = await start(t);
  await add('Open one');
  assert.equal('closed' in (await plan()), false);
});

test('closed goals follow the project scope, newest created first, at most 50', async (t) => {
  const { s, add, close, plan } = await start(t);
  const everyone = await add('For every project');
  const mine = await add('Mine', 'p1');
  const other = await add('Other', 'p2');
  await close(everyone, 'done');
  await close(mine, 'dropped');
  await close(other, 'done');
  assert.deepEqual((await plan('?project=p1')).closed, [
    { id: mine, title: 'Mine', project: 'Notch', state: 'dropped' },
    { id: everyone, title: 'For every project', project: null, state: 'done' },
  ]);
  assert.deepEqual((await plan()).closed.map((g: { title: string }) => g.title), ['Other', 'Mine', 'For every project']);
  const put = s.db.prepare("INSERT INTO goals (id, rank, title, state, created_at) VALUES (?,?,?,'done',?)");
  for (let i = 0; i < 60; i++) put.run(`old${i}`, 100 + i, `Old ${i}`, 0);
  const all = (await plan()).closed;
  assert.equal(all.length, 50);
  assert.equal(all[0].title, 'Other');
});

for (const state of ['done', 'dropped'] as const) {
  test(`a ${state} goal opens again at the end of the list, and Undo closes it as it was`, async (t) => {
    const { s, add, close, reopen, plan, titles, lines } = await start(t);
    const first = await add('First');
    await add('Second');
    await close(first, state);
    const before = lines();
    const r = await reopen(first);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.note, words('goal_reopened', { id: first }));
    assert.equal(r.json.note.plain, 'Goal opened again.');
    assert.notEqual(r.json.note.tech, r.json.note.plain);
    assert.equal(lines(), before + 1);
    assert.deepEqual(await titles(), ['Second', 'First']);
    assert.equal('closed' in (await plan()), false);
    assert.equal((await s.call('POST', `/api/undo/${r.json.changeId}`)).status, 200);
    assert.deepEqual(await titles(), ['Second']);
    assert.equal((await plan()).closed[0].state, state);
  });
}

test('an open goal and an unknown one are refused, and nothing changes', async (t) => {
  const { add, reopen, titles, lines } = await start(t);
  const id = await add('First');
  await add('Second');
  const before = lines();
  const open = await reopen(id);
  assert.equal(open.status, 400);
  assert.equal(code(open), 'plan_goal_no_title');
  const unknown = await reopen('nope');
  assert.equal(unknown.status, 404);
  assert.equal(code(unknown), 'plan_no_goal');
  assert.equal(lines(), before);
  assert.deepEqual(await titles(), ['First', 'Second']);
});
