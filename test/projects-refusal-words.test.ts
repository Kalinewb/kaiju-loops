// The refusals of the project routes about work, repository and name: a status, a code, a technical and a plain wording; nothing is written.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PROJECT_REFUSAL_CODES, words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';

function expectRefusal(r: { status: number; json: any }, status: number, code: (typeof PROJECT_REFUSAL_CODES)[number]) {
  const w = words(code);
  assert.equal(r.status, status, JSON.stringify(r.json));
  assert.equal(r.json.code, code);
  assert.equal(r.json.tech, w.tech);
  assert.equal(r.json.error, w.plain);
}

const count = (db: any, table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

test('every project refusal code has both wordings, and the plain one has no path in it', () => {
  assert.deepEqual([...PROJECT_REFUSAL_CODES], ['project_has_work', 'project_needs_repo', 'project_needs_name']);
  for (const code of PROJECT_REFUSAL_CODES) {
    const w = words(code);
    assert.ok(w.tech && w.plain && w.tech !== w.plain, code);
    assert.ok(!/[A-Za-z]\/[A-Za-z]/.test(w.plain), code);
  }
});

test('the plain sentences are the ones people already read', () => {
  assert.equal(words('project_has_work').plain, 'This project already has goals, ideas or tasks, so it was kept. Nothing was changed.');
  assert.equal(words('project_needs_repo').plain, 'Say where the code is before you finish: add the web address of the repository, or the folder on the machine. Nothing was changed.');
  assert.equal(words('project_needs_name').plain, 'Give the project a name before you finish. Nothing was changed.');
});

test('finishing a draft with no repository or no name is refused with its code and writes nothing', async (t) => {
  const s = await setup(); t.after(s.close);
  await s.login();
  const id = (await s.call('POST', '/api/projects', {})).json.id as string;
  const state = () => JSON.stringify(s.db.prepare('SELECT * FROM projects WHERE id=?').get(id));
  let before = state(); let n = count(s.db, 'changes');
  expectRefusal(await s.call('POST', `/api/projects/${id}/finish`), 400, 'project_needs_repo');
  assert.equal(state(), before); assert.equal(count(s.db, 'changes'), n);

  assert.equal((await s.call('PATCH', `/api/projects/${id}`, { repo_url: 'https://example.com/a/b.git' })).status, 200);
  before = state(); n = count(s.db, 'changes');
  expectRefusal(await s.call('POST', `/api/projects/${id}/finish`), 400, 'project_needs_name');
  assert.equal(state(), before); assert.equal(count(s.db, 'changes'), n);
});

test('an invalid settings change answers with the schema\'s own code and wordings and writes nothing', async (t) => {
  const s = await setup(); t.after(s.close);
  await s.login();
  const id = (await s.call('POST', '/api/projects', {})).json.id as string;
  const before = JSON.stringify(s.db.prepare('SELECT * FROM projects WHERE id=?').get(id)); const n = count(s.db, 'changes');
  const r = await s.call('PATCH', `/api/projects/${id}`, { stage: 'reckless' });
  assert.equal(r.status, 400);
  assert.ok(typeof r.json.code === 'string' && r.json.code.length > 0);
  assert.ok(r.json.tech && r.json.error && r.json.tech !== r.json.error);
  assert.equal(JSON.stringify(s.db.prepare('SELECT * FROM projects WHERE id=?').get(id)), before);
  assert.equal(count(s.db, 'changes'), n);
});

test('Undo of a project\'s add after it gained a task is refused through the Undo route with the code', async (t) => {
  const s = await setup(); t.after(s.close);
  await s.login();
  const added = await s.call('POST', '/api/projects', {});
  const id = added.json.id as string;
  const changeId = added.headers.get('x-change-id')!;
  s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, created_at, updated_at) VALUES ('X-1',?,1,'A task','triage',1,1,1)").run(id);
  const n = count(s.db, 'changes');
  expectRefusal(await s.call('POST', `/api/undo/${changeId}`), 409, 'project_has_work');
  assert.ok(s.db.prepare('SELECT 1 FROM projects WHERE id=?').get(id), 'the project was kept');
  assert.equal(count(s.db, 'changes'), n);
});
