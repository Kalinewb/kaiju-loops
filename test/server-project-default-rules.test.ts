// Finishing a project's setup gives it the four default "Who gets what" rules, once; Undo of the start does not count them as work.
import test from 'node:test';
import assert from 'node:assert/strict';
import { seedPresets } from '../server/presets-seed.ts';
import { DEFAULT_RULES } from '../shared/assign.ts';
import { addPersonFromTemplate } from '../server/engine/team.ts';
import { chooseAssignee } from '../server/engine/assign.ts';
import { giveRulesIfNone, rulesAreUntouched } from '../server/engine/rules-default.ts';
import { setup } from './helpers/server.ts';

async function started(t: { after: (f: () => void) => void }, preset?: string) {
  const s = setup();
  t.after(() => s.close());
  seedPresets(s.db);
  await s.login();
  const made = await s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/notch.git' });
  assert.equal(made.status, 201);
  const id = made.json.id as string;
  if (preset) s.db.prepare('UPDATE loops SET preset_id=? WHERE project_id=?').run(preset, id);
  const startChange = made.headers.get('x-change-id')!;
  const undoFinish = async () => assert.equal((await s.call('POST', `/api/undo/${finishChange}`)).status, 200);
  let finishChange = '';
  const finish = async () => { const r = await s.call('POST', `/api/projects/${id}/finish`); finishChange ||= r.headers.get('x-change-id') ?? ''; return r; };
  const rules = async () => (await s.call('GET', `/api/projects/${id}/rules`)).json.rules as any[];
  const count = () => (s.db.prepare('SELECT count(*) AS n FROM assign_rules WHERE project_id=?').get(id) as { n: number }).n;
  const engineer = () => (s.db.prepare("SELECT id FROM people WHERE project_id=? AND template='engineer' ORDER BY sort, rowid").get(id) as { id: string }).id;
  return { s, id, startChange, finish, undoFinish, rules, count, engineer };
}

test('finishing gives the four rules in order, with the default wording, to the first engineer', async (t) => {
  const p = await started(t);
  assert.equal(p.count(), 0);
  assert.equal((await p.finish()).status, 200);
  const rows = await p.rules();
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map((r) => r.sort), [1, 2, 3, 4]);
  assert.deepEqual(rows.map((r) => r.labelTech), DEFAULT_RULES.map((r) => r.labelTech));
  assert.deepEqual(rows.map((r) => r.labelPlain), DEFAULT_RULES.map((r) => r.labelPlain));
  assert.deepEqual(rows.map((r) => r.tier), DEFAULT_RULES.map((r) => r.tier));
  for (const r of rows) assert.equal(r.personId, p.engineer());
  assert.deepEqual(rows[0].match, { area: 'database changes' });
  assert.deepEqual(rows[1].match, { failedMin: 2 });
  assert.deepEqual(rows[3].match, {});
  assert.equal(rows[0].thenPersonId, null, 'the product team has no database reviewer');
});

test('the first rule names the database reviewer when the project has one', async (t) => {
  const p = await started(t);
  await p.finish();
  p.s.db.prepare('DELETE FROM assign_rules WHERE project_id=?').run(p.id);
  const reviewer = addPersonFromTemplate(p.s.db, p.id, 'database-reviewer')!;
  assert.equal(giveRulesIfNone(p.s.db, p.id), 4);
  assert.equal((await p.rules())[0].thenPersonId, reviewer);
  assert.equal((await p.rules())[1].thenPersonId, null);
  assert.equal(rulesAreUntouched(p.s.db, p.id), true);
});

test('finishing again adds none', async (t) => {
  const p = await started(t);
  await p.finish();
  await p.finish();
  assert.equal(p.count(), 4);
});

test('a project that already had a rule gets none added', async (t) => {
  const p = await started(t);
  await p.finish();
  p.s.db.prepare('DELETE FROM assign_rules WHERE project_id=?').run(p.id);
  const added = await p.s.call('POST', `/api/projects/${p.id}/rules`, { match: { kind: 'bug' }, personId: p.engineer(), labelTech: 'Bugs → Engineer', labelPlain: 'Bugs go to an engineer' });
  assert.equal(added.status, 201);
  await p.finish();
  assert.equal(p.count(), 1);
});

test('a preset with no engineer gets none', async (t) => {
  const p = await started(t, 'audit-only');
  assert.equal((await p.finish()).status, 200);
  assert.equal(p.count(), 0);
});

test('Undo of the start succeeds while the rules are untouched and takes them with it', async (t) => {
  const p = await started(t);
  await p.finish();
  assert.equal(rulesAreUntouched(p.s.db, p.id), true);
  await p.undoFinish();
  const undone = await p.s.call('POST', `/api/undo/${p.startChange}`);
  assert.equal(undone.status, 200);
  assert.equal(p.count(), 0);
});

test('Undo of the start is refused once a rule was edited', async (t) => {
  const p = await started(t);
  await p.finish();
  const [first] = await p.rules();
  const edited = await p.s.call('PATCH', `/api/rules/${first.id}`, { labelPlain: 'Database work goes to the best engineer' });
  assert.equal(edited.status, 200);
  assert.equal(rulesAreUntouched(p.s.db, p.id), false);
  await p.undoFinish();
  const undone = await p.s.call('POST', `/api/undo/${p.startChange}`);
  assert.equal(undone.status, 409);
  assert.equal(undone.json.code, 'project_has_work');
  assert.equal(p.count(), 4);
});

test('Undo of the start is refused once a rule was added', async (t) => {
  const p = await started(t);
  await p.finish();
  const added = await p.s.call('POST', `/api/projects/${p.id}/rules`, { match: { kind: 'bug' }, personId: p.engineer(), labelTech: 'Bugs → Engineer', labelPlain: 'Bugs go to an engineer' });
  assert.equal(added.status, 201);
  await p.undoFinish();
  const undone = await p.s.call('POST', `/api/undo/${p.startChange}`);
  assert.equal(undone.status, 409);
  assert.equal(undone.json.code, 'project_has_work');
  assert.equal(p.count(), 5);
});

test('a task whose files hit the database area goes to the engineer by the stored first rule', async (t) => {
  const p = await started(t);
  await p.finish();
  const [first] = await p.rules();
  const chosen = chooseAssignee(p.s.db, {
    id: 't1', project_id: p.id, kind: 'feature', title: 'Add a column', files: JSON.stringify(['server/migrations/002-more.sql']),
    attempts_count: 0, assignee_person_id: null,
  });
  assert.equal(chosen?.person.id, p.engineer());
  assert.equal(chosen?.ruleTier, 'strong');
  assert.equal(chosen?.reason.code, 'assign_rule');
  assert.equal(first.tier, 'strong');
});
