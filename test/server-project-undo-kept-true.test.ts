// The refused Undo of a new project names the real cause: a switched-off person is not a changed rule, and a project held
// by work VibMngr did does not claim goals, ideas or tasks.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { addPersonFromTemplate } from '../server/engine/team.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { words } from '../shared/words.ts';
import { all, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

const PEOPLE = 'The people of this project were changed, so it was kept. Nothing was undone.';
const RULES = 'The rules for who gets what were changed in this project, so it was kept. Nothing was undone.';
const WORK = 'VibMngr already did work for this project, so it was kept. Nothing was changed.';

async function world(t: TestContext) {
  const s = setup();
  t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const ok = async (reply: Promise<Reply>) => {
    const r = await reply;
    assert.ok(r.status === 200 || r.status === 201, JSON.stringify(r.json));
    return r;
  };
  const added = await ok(s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/notch.git' }));
  const id = added.json.id as string;
  const start = added.headers.get('x-change-id')!;
  const undo = () => s.call('POST', `/api/undo/${start}`);
  const finish = () => ok(s.call('POST', `/api/projects/${id}/finish`));
  const undoFinish = (r: Reply) => ok(s.call('POST', `/api/undo/${r.headers.get('x-change-id')}`));
  const person = (template: string) => one<{ id: string }>(s.db, 'SELECT id FROM people WHERE project_id=? AND template=? ORDER BY sort', id, template).id;
  const switchOff = (personId: string) => ok(s.call('PATCH', `/api/people/${personId}`, { working: false }));
  const firstRule = () => one<{ id: string }>(s.db, 'SELECT id FROM assign_rules WHERE project_id=? ORDER BY sort', id).id;
  const stored = () => ['projects', 'loops', 'people', 'assign_rules', 'jobs', 'changes'].map((table) => all(s.db, `SELECT * FROM ${table} ORDER BY rowid`));
  const refused = async (kept: 'people' | 'rules' | 'work', plain: string) => {
    const before = stored();
    const r = await undo();
    assert.equal(r.status, 409, JSON.stringify(r.json));
    const { tech } = words('project_has_work', { kept });
    assert.ok(tech.includes(`kept=${kept}`), tech);
    assert.deepEqual([r.json.code, r.json.tech, r.json.error], ['project_has_work', tech, plain]);
    assert.deepEqual(stored(), before, 'a refusal changes nothing');
  };
  return { s, id, ok, undo, finish, undoFinish, person, switchOff, firstRule, refused };
}

test('a switched-off engineer is a changed person, not a changed rule', async (t) => {
  const w = await world(t);
  await w.undoFinish(await w.finish());
  await w.switchOff(w.person('engineer'));
  await w.refused('people', PEOPLE);
});

test('a switched-off database reviewer is a changed person, not a changed rule', async (t) => {
  const w = await world(t);
  const finished = await w.finish();
  // The usual team has no database reviewer, so the rules are given again with one.
  const reviewer = addPersonFromTemplate(w.s.db, w.id, 'database-reviewer')!;
  w.s.db.prepare('DELETE FROM assign_rules WHERE project_id=?').run(w.id);
  await w.finish();
  assert.equal(one<{ then_person_id: string }>(w.s.db, 'SELECT then_person_id FROM assign_rules WHERE id=?', w.firstRule()).then_person_id, reviewer);
  await w.undoFinish(finished);
  await w.switchOff(reviewer);
  await w.refused('people', PEOPLE);
});

for (const off of [false, true]) {
  test(`a rule the owner changed is named as the rules${off ? ', also with a switched-off engineer' : ''}`, async (t) => {
    const w = await world(t);
    await w.undoFinish(await w.finish());
    await w.ok(w.s.call('PATCH', `/api/rules/${w.firstRule()}`, { tier: 'small' }));
    if (off) await w.switchOff(w.person('engineer'));
    await w.refused('rules', RULES);
  });
}

test('a rule the owner gave to another engineer is named as the rules', async (t) => {
  const w = await world(t);
  await w.undoFinish(await w.finish());
  const extra = await w.ok(w.s.call('POST', `/api/projects/${w.id}/people`, { template: 'engineer', name: 'Extra', job_line: 'Builds tasks' }));
  await w.ok(w.s.call('PATCH', `/api/rules/${w.firstRule()}`, { personId: extra.json.id }));
  await w.refused('rules', RULES);
});

test('a project held only by a job says that VibMngr did work', async (t) => {
  const w = await world(t);
  w.s.db.prepare("INSERT INTO jobs (id, kind, project_id, payload, state, created_at) VALUES ('j1','checks',?,'{}','done',1)").run(w.id);
  await w.refused('work', WORK);
});

test('an untouched new project is still taken back by Undo', async (t) => {
  const w = await world(t);
  await w.undoFinish(await w.finish());
  await w.ok(w.undo());
  assert.deepEqual(all(w.s.db, 'SELECT id FROM projects'), []);
});
