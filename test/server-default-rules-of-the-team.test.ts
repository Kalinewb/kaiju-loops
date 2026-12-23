// The first "Who gets what" rules name only people of the project's team, never somebody of another loop.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chooseAssignee } from '../server/engine/assign.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { setup } from './helpers/server.ts';

async function started(t: TestContext, preset?: string) {
  const s = setup();
  t.after(() => s.close());
  seedPresets(s.db);
  await s.login();
  const made = await s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/notch.git' });
  assert.equal(made.status, 201);
  const id = made.json.id as string;
  if (preset) assert.equal((await s.call('PATCH', `/api/loops/${id}/settings`, { preset_id: preset })).status, 200);
  const startChange = made.headers.get('x-change-id')!;
  const finish = async () => {
    const r = await s.call('POST', `/api/projects/${id}/finish`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.headers.get('x-change-id');
  };
  const rules = async () => (await s.call('GET', `/api/projects/${id}/rules`)).json.rules as any[];
  const removeRules = async () => {
    for (const r of await rules()) assert.equal((await s.call('DELETE', `/api/rules/${r.id}`)).status, 200);
  };
  /** The people of the team's Build and checking loops, in the team's order. */
  const team = async () => (await s.call('GET', `/api/projects/${id}/people`)).json.people as any[];
  const engineers = async () => (await team()).filter((p) => p.template === 'engineer');
  const maintainer = () => (s.db.prepare("SELECT id FROM people WHERE project_id=? AND name='Maintainer'").get(id) as { id: string }).id;
  return { s, id, startChange, finish, rules, removeRules, team, engineers, maintainer };
}

test('(1) with no engineer in the team, finishing twice leaves no rule', async (t) => {
  const p = await started(t, 'audit-only');
  await p.finish();
  assert.ok(p.maintainer(), 'another loop has an engineer');
  await p.finish();
  assert.deepEqual(await p.rules(), []);
});

test('(2) a team with engineers chosen afterwards gets the Build loop\'s ready task', async (t) => {
  const p = await started(t, 'audit-only');
  await p.finish();
  await p.finish();
  assert.equal((await p.s.call('PATCH', `/api/loops/${p.id}/settings`, { preset_id: 'product-team' })).status, 200);
  const chosen = chooseAssignee(p.s.db, {
    id: 't1', project_id: p.id, kind: 'feature', title: 'Add a column', files: JSON.stringify(['server/migrations/002-more.sql']),
    attempts_count: 0, assignee_person_id: null,
  }, p.id);
  assert.ok((await p.engineers()).some((e) => e.id === chosen?.person.id), 'an engineer of the Build loop');
  assert.notEqual(chosen?.person.id, p.maintainer());
});

test('(3) with the team\'s engineers switched off, finishing again writes no rule for another loop\'s engineer', async (t) => {
  const p = await started(t);
  await p.finish();
  await p.removeRules();
  for (const e of await p.engineers()) assert.equal((await p.s.call('PATCH', `/api/people/${e.id}`, { working: false })).status, 200);
  await p.finish();
  assert.deepEqual(await p.rules(), []);
});

test('(4) the rules go to the team\'s first engineer, also when another loop\'s engineer comes first', async (t) => {
  const p = await started(t);
  await p.finish();
  await p.removeRules();
  const first = (await p.engineers())[0].id as string;
  // No route changes the order of people.
  p.s.db.prepare('UPDATE people SET sort=-1 WHERE id=?').run(p.maintainer());
  await p.finish();
  const rows = await p.rules();
  assert.equal(rows.length, 4);
  for (const r of rows) assert.equal(r.personId, first);
});

test('(5) the database reviewer named is one of the team, never one of an added loop', async (t) => {
  const p = await started(t);
  await p.finish();
  await p.removeRules();
  const added = await p.s.call('POST', `/api/projects/${p.id}/loops`, { name: 'Data', job: 'check', wakes: 'daily', people: [{ template: 'database-reviewer', count: 1 }] });
  assert.equal(added.status, 201, JSON.stringify(added.json));
  await p.finish();
  assert.equal((await p.rules())[0].thenPersonId, null);

  await p.removeRules();
  const joined = await p.s.call('POST', `/api/projects/${p.id}/people`, { template: 'database-reviewer', name: 'Database reviewer', job_line: 'Reviews database changes' });
  assert.equal(joined.status, 201, JSON.stringify(joined.json));
  const reviewer = joined.json.id as string;
  const where = p.s.db.prepare('SELECT l.of_team, l.job FROM people p JOIN loops l ON l.id=p.loop_id WHERE p.id=?').get(reviewer) as { of_team: number; job: string };
  assert.deepEqual([where.of_team, where.job], [1, 'check'], 'in the team\'s own checking loop');
  await p.finish();
  assert.equal((await p.rules())[0].thenPersonId, reviewer);
});

test('(6) Undo of the project\'s start still works while the rules are untouched', async (t) => {
  const p = await started(t);
  const finishChange = await p.finish();
  assert.equal((await p.rules()).length, 4);
  assert.equal((await p.s.call('POST', `/api/undo/${finishChange}`)).status, 200);
  const undone = await p.s.call('POST', `/api/undo/${p.startChange}`);
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  assert.deepEqual(p.s.db.prepare('SELECT 1 FROM assign_rules').all(), []);
});
