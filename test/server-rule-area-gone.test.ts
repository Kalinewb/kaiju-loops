// "Who gets what" says so when a rule names a sensitive area the project does not have, and its refusals name no field
// of the program.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chooseAssignee } from '../server/engine/assign.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { words } from '../shared/words.ts';
import { joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const NOTE = words('rule_area_gone', { area: 'Payments' });

async function server(t: TestContext) {
  const s = setup();
  t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const machine = joinMachine(s.db).machine_id;
  const make = async (name: string) => {
    const made = await s.call('POST', '/api/projects', { name, repo_url: `https://github.com/example/${name}.git`, machine_id: machine });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const id = made.json.id as string;
    assert.equal((await s.call('POST', `/api/projects/${id}/finish`)).status, 200);
    // The project's own first areas and rules would be in the way.
    s.db.prepare('DELETE FROM assign_rules WHERE project_id=?').run(id);
    s.db.prepare('DELETE FROM sensitive_areas WHERE project_id=?').run(id);
    return id;
  };
  const id = await make('notch');
  const addArea = async (name: string, project = id) => {
    const r = await s.call('POST', `/api/projects/${project}/areas`, { name, globs: ['pay/**'] });
    assert.ok(r.status < 300, JSON.stringify(r.json));
    return ((await s.call('GET', `/api/projects/${project}/areas`)).json.areas as { id: string; name: string }[]).find((a) => a.name === name)!.id;
  };
  const engineer = (s.db.prepare("SELECT id FROM people WHERE project_id=? AND template='engineer' AND name<>'Maintainer' ORDER BY sort, rowid").get(id) as { id: string }).id;
  const addRule = async (match: object, personId = engineer) => {
    const r = await s.call('POST', `/api/projects/${id}/rules`, { match, personId, labelTech: 'tech', labelPlain: 'plain' });
    assert.equal(r.status, 201, JSON.stringify(r.json));
  };
  const rules = async () => (await s.call('GET', `/api/projects/${id}/rules`)).json.rules as { note?: { code: string; tech: string; plain: string } }[];
  const pick = () => chooseAssignee(s.db, { id: 'T-1', project_id: id, kind: 'repair', title: 'Fix it', files: '["pay/a.ts"]', attempts_count: 0, assignee_person_id: null }, id);
  return { s, id, make, addArea, addRule, rules, pick, engineer };
}

test('a rule for an area of the project has no note, however it is spelled', async (t) => {
  const p = await server(t);
  await p.addArea('Payments');
  await p.addRule({ area: 'Payments' });
  await p.addRule({ area: ' PAYMENTS ' });
  for (const r of await p.rules()) assert.equal('note' in r, false);
  assert.equal(p.pick()!.reason.code, 'assign_rule');
});

test('after the area is removed its rules say they match nothing, and no pick goes by them', async (t) => {
  const p = await server(t);
  const area = await p.addArea('Payments');
  await p.addRule({ area: 'Payments' });
  await p.addRule({ area: 'Payments', kind: 'repair' });
  assert.equal((await p.s.call('DELETE', `/api/areas/${area}`)).status, 200);
  const notes = (await p.rules()).map((r) => r.note);
  assert.deepEqual(notes, [NOTE, NOTE]);
  assert.equal(NOTE.plain, 'There is no sensitive area "Payments" in this project now, so this rule matches nothing.');
  assert.match(NOTE.tech, /Payments.*can never hold/);
  assert.notEqual(p.pick()?.reason.code, 'assign_rule');
});

test('Undo of the removal takes the note away, and so does adding an area of that name', async (t) => {
  const p = await server(t);
  const area = await p.addArea('Payments');
  await p.addRule({ area: 'Payments' });
  const removed = await p.s.call('DELETE', `/api/areas/${area}`);
  assert.equal((await p.s.call('POST', `/api/undo/${removed.json.changeId}`)).status, 200);
  assert.equal('note' in (await p.rules())[0], false);
  assert.equal((await p.s.call('DELETE', `/api/areas/${area}`)).status, 200);
  assert.ok((await p.rules())[0].note);
  await p.addArea('payments');
  assert.equal('note' in (await p.rules())[0], false);
});

test('after the area is renamed the rules follow it and have no note', async (t) => {
  const p = await server(t);
  const area = await p.addArea('Payments');
  await p.addRule({ area: 'Payments' });
  assert.equal((await p.s.call('PATCH', `/api/areas/${area}`, { name: 'Money' })).status, 200);
  assert.equal('note' in (await p.rules())[0], false);
});

test('a gone area is said before the loop of the person the rule names', async (t) => {
  const p = await server(t);
  const watch = await p.s.call('POST', `/api/projects/${p.id}/loops`, { name: 'Watch', job: 'check', wakes: 'on_ask', people: [{ template: 'qa-tester', count: 1 }] });
  assert.equal(watch.status, 201, JSON.stringify(watch.json));
  const tester = (p.s.db.prepare('SELECT id FROM people WHERE loop_id=?').get(watch.json.id) as { id: string }).id;
  await p.addRule({ area: 'Payments' }, tester);
  assert.deepEqual((await p.rules())[0].note, NOTE);
  await p.addArea('Payments');
  assert.equal((await p.rules())[0].note!.code, 'rule_no_loop');
});

test('an area of another project with the same name does not count', async (t) => {
  const p = await server(t);
  await p.addArea('Payments', await p.make('other'));
  await p.addRule({ area: 'Payments' });
  assert.deepEqual((await p.rules())[0].note, NOTE);
});

test('a match that cannot be read gives no such note', async (t) => {
  const p = await server(t);
  await p.addRule({ area: 'Payments' });
  p.s.db.prepare('UPDATE assign_rules SET match=?').run('{"area":"Payments","colour":"red"}');
  assert.equal('note' in (await p.rules())[0], false);
});

test('the plain refusals of a rule name no field of the program', () => {
  for (const code of ['rule_bad_match', 'rule_bad_place', 'rule_bad_tier'] as const) {
    const { plain } = words(code, { n: 3 });
    for (const field of ['match', 'failedMin', 'object', '"to"', 'tier']) assert.equal(plain.includes(field), false, `${code}: ${field}`);
  }
});
