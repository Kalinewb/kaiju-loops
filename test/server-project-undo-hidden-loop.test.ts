// A team's checking loop with nobody in it is not listed, so it never stops the Undo of a new project, whatever the owner
// did to it while somebody was in it.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { seedPresets } from '../server/presets-seed.ts';
import { all, joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

const PLAIN = (name: string) => `You added or changed the loop "${name}" in this project, so it was kept. Nothing was changed.`;
/** The loop made for a translator, who looks at every 10 merges: no checking loop of the team has that moment. */
const MADE = 'Checks every 10 merges';

async function server(t: TestContext) {
  const s = setup();
  t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const machine = joinMachine(s.db).machine_id;

  const ok = async (reply: Promise<Reply>) => {
    const r = await reply;
    assert.ok(r.status === 200 || r.status === 201, JSON.stringify(r.json));
    return r;
  };
  const change = (r: Reply) => r.headers.get('x-change-id')!;
  const make = async () => {
    const r = await ok(s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/notch.git', machine_id: machine }));
    return { id: r.json.id as string, start: change(r) };
  };
  const undo = (changeId: string) => s.call('POST', `/api/undo/${changeId}`);
  const loops = async (id: string) => (await ok(s.call('GET', `/api/projects/${id}/loops`))).json.loops as any[];
  /** Somebody who only looks around, added to the project, and the loop made for them. */
  const addLooker = async (p: { id: string; start: string }) => {
    const added = await ok(s.call('POST', `/api/projects/${p.id}/people`, { template: 'translator', name: 'Tia', job_line: 'Translates' }));
    const loop = (await loops(p.id)).find((l) => l.name === MADE);
    assert.ok(loop, 'a checking loop is made for them');
    return { ...p, person: added.json.id as string, adding: change(added), loop: loop.id as string };
  };
  const withLooker = async () => addLooker(await make());
  const rename = (loop: string) => ok(s.call('PATCH', `/api/project-loops/${loop}`, { name: 'Words' }));
  const stored = () => ['projects', 'loops', 'people', 'changes'].map((table) => all(s.db, `SELECT * FROM ${table} ORDER BY id`));
  const refused = async (changeId: string, name: string) => {
    const before = stored();
    const r = await undo(changeId);
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.deepEqual([r.json.code, r.json.error], ['project_has_loop', PLAIN(name)]);
    assert.deepEqual(stored(), before, 'a refusal changes nothing');
  };
  const gone = async (changeId: string) => {
    await ok(undo(changeId));
    assert.deepEqual(stored().slice(0, 3), [[], [], []], 'no project, loop or person is left');
  };
  /** Takes the adding of the person back, which leaves their loop empty, stored and not listed. */
  const takeBack = async (p: { id: string; adding: string; loop: string }) => {
    await ok(undo(p.adding));
    assert.ok(!(await loops(p.id)).some((l) => l.id === p.loop), 'the empty loop is not listed');
    assert.ok(all<{ id: string }>(s.db, 'SELECT id FROM loops').some((l) => l.id === p.loop), 'and is still stored');
  };
  return { ...s, ok, make, loops, addLooker, withLooker, rename, refused, gone, takeBack };
}

test('a renamed checking loop left with nobody does not stop the Undo', async (t) => {
  const s = await server(t);
  const p = await s.withLooker();
  await s.rename(p.loop);
  await s.takeBack(p);
  await s.gone(p.start);
});

test('a started and paused checking loop left with nobody does not stop the Undo', async (t) => {
  const s = await server(t);
  const made = await s.make();
  // A loop is started only in a project that is set up.
  const finished = await s.ok(s.call('POST', `/api/projects/${made.id}/finish`));
  const p = await s.addLooker(made);
  await s.ok(s.call('POST', `/api/project-loops/${p.loop}/start`));
  await s.ok(s.call('POST', `/api/project-loops/${p.loop}/stop`));
  await s.takeBack(p);
  await s.ok(s.call('POST', `/api/undo/${finished.headers.get('x-change-id')}`));
  await s.gone(p.start);
});

test('the renamed checking loop stops the Undo while somebody is in it', async (t) => {
  const s = await server(t);
  const p = await s.withLooker();
  await s.rename(p.loop);
  await s.refused(p.start, 'Words');
});

test('a resting person counts as somebody in the loop', async (t) => {
  const s = await server(t);
  const p = await s.withLooker();
  await s.rename(p.loop);
  await s.ok(s.call('PATCH', `/api/people/${p.person}`, { working: false }));
  await s.refused(p.start, 'Words');
});

test('a renamed checking loop that came with the team and has its people stops the Undo', async (t) => {
  const s = await server(t);
  const p = await s.make();
  const finished = await s.ok(s.call('POST', `/api/projects/${p.id}/finish`));
  const loop = (await s.loops(p.id)).find((l) => l.job === 'check');
  assert.ok(loop.people.length);
  await s.rename(loop.id);
  await s.ok(s.call('POST', `/api/undo/${finished.headers.get('x-change-id')}`));
  await s.refused(p.start, 'Words');
});

test('an empty loop the owner added still stops the Undo', async (t) => {
  const s = await server(t);
  const p = await s.make();
  await s.ok(s.call('POST', `/api/projects/${p.id}/loops`, { name: 'Errands', job: 'maintain' }));
  await s.refused(p.start, 'Errands');
});
