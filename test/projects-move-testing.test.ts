// A project keeps its machine, address and main line while its tests or a deploy run, and an Undo that would need a
// short name another project now uses is refused. Both refusals have a code and both wordings, and write nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { words } from '../shared/words.ts';
import { joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

const TESTING = 'The tests of this project are running, or it is being deployed. Wait until that is done, then change this. Nothing was changed.';
const TAKEN = 'Another project now uses the short name that this one had, so this cannot be undone. Nothing was changed.';
const REPO = 'https://github.com/example/notch.git';
const KINDS = ['batch', 'bisect', 'deploy'] as const;

async function start(t: TestContext) {
  const s = setup();
  t.after(s.close);
  await s.login();
  const laptop = joinMachine(s.db, 'Laptop').machine_id;
  const desk = joinMachine(s.db, 'Desk').machine_id;

  const add = async (body: unknown = { name: 'Notch', repo_url: REPO, machine_id: laptop }) => {
    const r = await s.call('POST', '/api/projects', body);
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r;
  };
  const patch = (id: string, body: unknown) => s.call('PATCH', `/api/projects/${id}`, body);
  const undo = (r: Reply) => s.call('POST', `/api/undo/${r.headers.get('x-change-id')}`);
  /** A change to each of the three fields that a running job is tied to. */
  const moves: Record<string, unknown>[] = [{ machine_id: desk }, { repo_url: 'https://github.com/example/other.git' }, { main_branch: 'trunk' }];
  let jobs = 0;
  /** Gives the project a job, leased unless said otherwise, and returns how to end it. */
  const job = (project: string, kind: string, state = 'leased') => {
    const jobId = `j-${++jobs}`;
    s.db.prepare('INSERT INTO jobs (id, kind, project_id, state, created_at) VALUES (?,?,?,?,1)').run(jobId, kind, project, state);
    return () => { s.db.prepare("UPDATE jobs SET state='done', ended_at=2 WHERE id=?").run(jobId); };
  };
  /** Everything a refused request must leave as it is: the stored rows, the undo log and what the screens were told. */
  const state = () => JSON.stringify([
    s.db.prepare('SELECT * FROM projects ORDER BY id').all(),
    s.db.prepare('SELECT * FROM loops ORDER BY project_id').all(),
    s.db.prepare('SELECT * FROM changes ORDER BY rowid').all(),
    s.hub.lastId,
  ]);
  const refused = async (send: () => Promise<Reply>, code: 'project_move_testing' | 'project_key_taken', what: string) => {
    const before = state();
    const r = await send();
    assert.equal(r.status, 409, `${what}: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.code, code, what);
    assert.equal(r.json.error, code === 'project_move_testing' ? TESTING : TAKEN, what);
    assert.equal(r.json.tech, words(code).tech, what);
    assert.ok(r.json.tech, what);
    assert.equal(r.headers.get('x-change-id'), null, what);
    assert.equal(state(), before, what);
  };
  return { ...s, add, laptop, moves, patch, undo, job, refused };
}

for (const kind of KINDS) {
  test(`while a ${kind} job runs, the machine, the address and the main line stay, by change, Undo and Undo of the Undo`, async (t) => {
    const s = await start(t);
    const id = (await s.add()).json.id as string;
    for (const move of s.moves) {
      const what = `${kind} ${JSON.stringify(move)}`;
      let end = s.job(id, kind);
      await s.refused(() => s.patch(id, move), 'project_move_testing', `change ${what}`);
      end();

      // Once the job has ended, the change is accepted and can be undone.
      const changed = await s.patch(id, move);
      assert.equal(changed.status, 200, JSON.stringify(changed.json));
      end = s.job(id, kind);
      await s.refused(() => s.undo(changed), 'project_move_testing', `undo ${what}`);
      end();
      const back = await s.undo(changed);
      assert.equal(back.status, 200, JSON.stringify(back.json));
      end = s.job(id, kind);
      await s.refused(() => s.undo(back), 'project_move_testing', `redo ${what}`);
      end();
    }
  });
}

test('with a job running, the stored value again and the free fields are accepted', async (t) => {
  const s = await start(t);
  const id = (await s.add()).json.id as string;
  for (const kind of KINDS) s.job(id, kind);
  const tied = { machine_id: s.laptop, repo_url: REPO, main_branch: 'main' };
  const same = await s.patch(id, tied);
  assert.equal(same.status, 200, JSON.stringify(same.json));
  assert.equal(same.headers.get('x-change-id'), null);
  for (const free of [{ name: 'Renamed' }, { release_branch: 'release' }, { stage: 'maintained' }, { owner_only_paths: ['docs/'] }]) {
    const r = await s.patch(id, { ...free, ...tied });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal((await s.undo(r)).status, 200, JSON.stringify(free));
  }
});

test('a finished job, a job of another kind and a job of another project do not matter', async (t) => {
  const s = await start(t);
  const id = (await s.add()).json.id as string;
  const other = (await s.add({ name: 'Kaiju' })).json.id as string;
  for (const kind of KINDS) {
    for (const state of ['queued', 'done', 'failed', 'lost']) s.job(id, kind, state);
    s.job(other, kind);
  }
  for (const kind of ['build', 'checks', 'review', 'merge', 'role', 'plain']) s.job(id, kind);
  for (const move of s.moves) {
    const r = await s.patch(id, move);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const back = await s.undo(r);
    assert.equal(back.status, 200, JSON.stringify(back.json));
  }
});

test('with a task under way and a job running, the answer is about the task', async (t) => {
  const s = await start(t);
  const id = (await s.add()).json.id as string;
  s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage_since, created_at, updated_at) VALUES ('T-1',?,1,'A task',1,1,1)").run(id);
  s.db.prepare("INSERT INTO attempts (id, task_id, n, started_at) VALUES ('a-1','T-1',1,1)").run();
  s.job(id, 'batch');
  const r = await s.patch(id, { main_branch: 'trunk' });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'project_move_busy');
});

/** A project started without a name, then given one and finished, so that its short name follows the name. */
async function finished(s: Awaited<ReturnType<typeof start>>) {
  const id = (await s.add({})).json.id as string;
  assert.equal((await s.patch(id, { name: 'Notch', repo_url: REPO })).status, 200);
  const done = await s.call('POST', `/api/projects/${id}/finish`);
  assert.equal(done.status, 200, JSON.stringify(done.json));
  const key = () => (s.db.prepare('SELECT key FROM projects WHERE id=?').get(id) as { key: string }).key;
  assert.equal(key(), 'N');
  return { done, key };
}

test('Undo of a finish is refused once another project has taken the old short name', async (t) => {
  const s = await start(t);
  const { done } = await finished(s);
  await s.add({});
  await s.refused(() => s.undo(done), 'project_key_taken', 'undo of the finish');
});

test('Undo of a finish works when nobody took the old short name', async (t) => {
  const s = await start(t);
  const { done, key } = await finished(s);
  const r = await s.undo(done);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(key(), 'P');
});

test('Undo of the Undo of a start is refused once another project has taken the short name', async (t) => {
  const s = await start(t);
  const back = await s.undo(await s.add({ name: 'Notch' }));
  assert.equal(back.status, 200, JSON.stringify(back.json));
  await s.add({ name: 'Nova' });
  await s.refused(() => s.undo(back), 'project_key_taken', 'undo of the undo of the start');
});
