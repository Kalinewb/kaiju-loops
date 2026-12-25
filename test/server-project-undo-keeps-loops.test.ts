// Undo of a new project removes it with its loops, so it is refused while the project holds a loop the owner added or
// changed. The "Look after" loop a new project gets goes with it only while nobody touched it.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { seedPresets } from '../server/presets-seed.ts';
import { all, joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

const PLAIN = (name: string) => `You added or changed the loop "${name}" in this project, so it was kept. Nothing was changed.`;

async function server(t: TestContext) {
  const s = setup();
  t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const machine = joinMachine(s.db).machine_id;

  const make = async () => {
    const r = await s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/notch.git', machine_id: machine });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return { id: r.json.id as string, start: r.headers.get('x-change-id')! };
  };
  const undo = (changeId: string) => s.call('POST', `/api/undo/${changeId}`);
  const ok = async (reply: Promise<Reply>) => {
    const r = await reply;
    assert.ok(r.status === 200 || r.status === 201, JSON.stringify(r.json));
    return r;
  };
  const change = (r: Reply) => r.headers.get('x-change-id')!;
  /** A project whose setup was finished and then taken back, which leaves its team and "Look after". */
  const setUp = async (between: (id: string) => Promise<unknown> = async () => {}) => {
    const p = await make();
    const finished = change(await ok(s.call('POST', `/api/projects/${p.id}/finish`)));
    await between(p.id);
    await ok(undo(finished));
    return p;
  };
  const lookAfter = async (id: string) =>
    ((await s.call('GET', `/api/projects/${id}/loops`)).json.loops as any[]).find((l) => l.job === 'maintain');
  const stored = () => ['projects', 'loops', 'people', 'changes'].map((t2) => all(s.db, `SELECT * FROM ${t2} ORDER BY id`));
  const refused = async (changeId: string, name: string) => {
    const before = stored();
    const r = await undo(changeId);
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.deepEqual([r.json.code, r.json.tech, r.json.error], ['project_has_loop', 'project refused: it has a loop the owner added or changed', PLAIN(name)]);
    assert.deepEqual(stored(), before, 'a refusal changes nothing');
  };
  const gone = async (changeId: string) => {
    await ok(undo(changeId));
    assert.deepEqual(stored().slice(0, 3), [[], [], []], 'no project, loop or person is left');
  };
  return { ...s, make, undo, ok, change, setUp, lookAfter, refused, gone };
}

test('a loop the owner added with nobody in it stops the Undo; once removed the Undo works', async (t) => {
  const s = await server(t);
  const p = await s.make();
  const added = (await s.ok(s.call('POST', `/api/projects/${p.id}/loops`, { name: 'Errands', job: 'maintain' }))).json;
  await s.refused(p.start, 'Errands');
  await s.ok(s.call('DELETE', `/api/project-loops/${added.id}`));
  await s.gone(p.start);
});

test('a loop with people the owner added is named as a loop, not as goals, ideas or tasks', async (t) => {
  const s = await server(t);
  const p = await s.make();
  await s.ok(s.call('POST', `/api/projects/${p.id}/loops`, { name: 'Errands', job: 'maintain', people: [{ template: 'engineer', count: 1 }] }));
  await s.refused(p.start, 'Errands');
});

test('the untouched automatic loop goes away with the project, also after the Build loop was changed', async (t) => {
  const s = await server(t);
  const p = await s.setUp((id) => s.ok(s.call('PATCH', `/api/loops/${id}/settings`, { goal: 'fast' })));
  assert.ok(await s.lookAfter(p.id));
  await s.gone(p.start);
});

test('the automatic loop the owner changed stops the Undo, and taking the change back allows it', async (t) => {
  for (const body of [{ name: 'Repairs' }, { goal: 'fast' }, { reserve_pct: 30 }, { people: [] }]) {
    const s = await server(t);
    let changed = '';
    const p = await s.setUp(async (id) => {
      changed = s.change(await s.ok(s.call('PATCH', `/api/project-loops/${(await s.lookAfter(id)).id}`, body)));
    });
    await s.refused(p.start, 'name' in body ? 'Repairs' : 'Look after');
    await s.ok(s.undo(changed));
    await s.gone(p.start);
  }
});

test('the automatic loop the owner started and paused stops the Undo', async (t) => {
  const s = await server(t);
  const p = await s.setUp(async (id) => {
    const loop = (await s.lookAfter(id)).id;
    await s.ok(s.call('POST', `/api/project-loops/${loop}/start`));
    await s.ok(s.call('POST', `/api/project-loops/${loop}/stop`));
  });
  await s.refused(p.start, 'Look after');
});

test('the automatic loop the owner removed does not stop the Undo', async (t) => {
  const s = await server(t);
  const p = await s.setUp();
  await s.ok(s.call('DELETE', `/api/project-loops/${(await s.lookAfter(p.id)).id}`));
  await s.gone(p.start);
});
