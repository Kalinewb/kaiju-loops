// A project keeps its machine, address and main line while one of its tasks is under way: the change and its Undo are
// refused with a code and both wordings, and nothing is written or told to the screens.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { words } from '../shared/words.ts';
import { joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

const PLAIN = 'A task of this project is being worked on, or waits for your OK. Stop the loop on Loops, let the started tasks finish and answer any question, then change this. Nothing was changed.';
const REPO = 'https://github.com/example/notch.git';

async function start(t: TestContext) {
  const s = setup();
  t.after(s.close);
  await s.login();
  const laptop = joinMachine(s.db, 'Laptop').machine_id;
  const desk = joinMachine(s.db, 'Desk').machine_id;

  const add = async (name: string) => (await s.call('POST', '/api/projects', { name, repo_url: REPO, machine_id: laptop })).json.id as string;
  const id = await add('Notch');
  /** A change to each of the three fields that a task under way is tied to. */
  const moves: Record<string, unknown>[] = [{ machine_id: desk }, { repo_url: 'https://github.com/example/other.git' }, { main_branch: 'trunk' }];
  const patch = (body: unknown, project = id) => s.call('PATCH', `/api/projects/${project}`, body);
  const undo = (r: Reply) => s.call('POST', `/api/undo/${r.headers.get('x-change-id')}`);
  let tasks = 0;
  /** Gives the project a task with an open attempt, and returns how to end it. */
  const work = (project = id) => {
    const task = `T-${++tasks}`;
    s.db.prepare('INSERT INTO tasks (id, project_id, seq, title, stage_since, created_at, updated_at) VALUES (?,?,?,?,1,1,1)').run(task, project, tasks, 'A task');
    s.db.prepare('INSERT INTO attempts (id, task_id, n, started_at) VALUES (?,?,1,1)').run(`a-${task}`, task);
    return () => { s.db.prepare("UPDATE attempts SET ended_at=2, outcome='stopped' WHERE id=?").run(`a-${task}`); };
  };
  /** Everything a refused change must leave as it is: the stored row, the undo log and what the screens were told. */
  const state = () => JSON.stringify([
    s.db.prepare('SELECT * FROM projects WHERE id=?').get(id),
    s.db.prepare('SELECT * FROM changes ORDER BY rowid').all(),
    s.hub.lastId,
  ]);
  const refused = async (send: () => Promise<Reply>, what: string) => {
    const before = state();
    const r = await send();
    assert.equal(r.status, 409, `${what}: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.code, 'project_move_busy', what);
    assert.equal(r.json.error, PLAIN, what);
    assert.equal(r.json.tech, words('project_move_busy').tech, what);
    assert.equal(r.headers.get('x-change-id'), null, what);
    assert.equal(state(), before, what);
  };
  return { ...s, id, add, laptop, moves, patch, undo, work, refused };
}

test('with a task under way, the machine, the address and the main line cannot be changed', async (t) => {
  const s = await start(t);
  s.work();
  for (const move of s.moves) await s.refused(() => s.patch(move), JSON.stringify(move));
});

test('a change that mixes a tied field with a free one changes nothing at all', async (t) => {
  const s = await start(t);
  s.work();
  await s.refused(() => s.patch({ name: 'Renamed', stage: 'prototype', main_branch: 'trunk' }), 'mixed');
});

test('with a task under way, the stored value again and the free fields are accepted, and can be undone', async (t) => {
  const s = await start(t);
  s.work();
  const same = await s.patch({ machine_id: s.laptop, repo_url: REPO, main_branch: 'main' });
  assert.equal(same.status, 200, JSON.stringify(same.json));
  assert.equal(same.headers.get('x-change-id'), null);
  for (const free of [{ name: 'Renamed' }, { release_branch: 'release' }, { stage: 'maintained' }, { owner_only_paths: ['docs/'] }]) {
    // The stored values of the tied fields, sent along as a form does, do not get in the way.
    const r = await s.patch({ ...free, machine_id: s.laptop, repo_url: REPO, main_branch: 'main' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json.values, { ...r.json.values, ...free });
    assert.equal((await s.undo(r)).status, 200, JSON.stringify(free));
  }
});

test('once the attempt has ended, the change is accepted and can be undone', async (t) => {
  const s = await start(t);
  s.work()();
  for (const move of s.moves) {
    const before = (await s.call('GET', '/api/projects')).json.projects[0].values;
    const r = await s.patch(move);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json.values, { ...before, ...move });
    assert.equal((await s.undo(r)).status, 200);
    assert.deepEqual((await s.call('GET', '/api/projects')).json.projects[0].values, before);
  }
});

test('Undo of such a change, and Undo of that Undo, are refused once a task is under way', async (t) => {
  const s = await start(t);
  for (const move of s.moves) {
    const changed = await s.patch(move);
    assert.equal(changed.status, 200, JSON.stringify(changed.json));
    let end = s.work();
    await s.refused(() => s.undo(changed), `undo ${JSON.stringify(move)}`);
    end();
    const back = await s.undo(changed);
    assert.equal(back.status, 200, JSON.stringify(back.json));
    end = s.work();
    await s.refused(() => s.undo(back), `redo ${JSON.stringify(move)}`);
    end();
  }
});

test('a task under way in another project does not matter', async (t) => {
  const s = await start(t);
  s.work(await s.add('Kaiju'));
  for (const move of s.moves) {
    const r = await s.patch(move);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal((await s.undo(r)).status, 200);
  }
});
