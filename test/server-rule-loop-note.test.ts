// "Who gets what" says so when a rule names somebody whose work the Build loop does not decide: somebody in another loop
// that takes work, or somebody in a loop that only checks.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chooseAssignee } from '../server/engine/assign.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { RULE_ROW_NOTE_CODES, words } from '../shared/words.ts';
import { joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

async function project(t: TestContext) {
  const s = setup();
  t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const machine = joinMachine(s.db).machine_id;
  const made = await s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/notch.git', machine_id: machine });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const id = made.json.id as string;
  assert.equal((await s.call('POST', `/api/projects/${id}/finish`)).status, 200);
  const watch = await s.call('POST', `/api/projects/${id}/loops`, { name: 'Watch', job: 'check', wakes: 'on_ask', people: [{ template: 'qa-tester', count: 1 }] });
  assert.equal(watch.status, 201, JSON.stringify(watch.json));
  const who = (sql: string) => s.db.prepare(`SELECT id, name FROM people WHERE project_id=? AND ${sql} ORDER BY sort, rowid`).get(id) as { id: string; name: string };
  const engineer = who("template='engineer' AND name<>'Maintainer'");
  const maintainer = who("name='Maintainer'");
  const tester = who(`loop_id='${watch.json.id}'`);
  const lookAfter = (s.db.prepare("SELECT id FROM loops WHERE project_id=? AND job='maintain'").get(id) as { id: string }).id;
  // The project's own first rules would be tried first, so they are taken away.
  s.db.prepare('DELETE FROM assign_rules WHERE project_id=?').run(id);
  const add = async (personId: string, extra: object = {}) => {
    const r = await s.call('POST', `/api/projects/${id}/rules`, { match: { kind: 'repair' }, personId, labelTech: 'tech', labelPlain: 'plain', ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json.id as string;
  };
  const rules = async () => (await s.call('GET', `/api/projects/${id}/rules`)).json.rules as { id: string; note?: { code: string; tech: string; plain: string } }[];
  const pick = (loopId: string) => chooseAssignee(s.db, { id: 'T-1', project_id: id, kind: 'repair', title: 'Fix it', attempts_count: 0, assignee_person_id: null }, loopId);
  return { s, id, engineer, maintainer, tester, lookAfter, add, rules, pick };
}

test('a rule for the team\'s engineer has no note', async (t) => {
  const p = await project(t);
  await p.add(p.engineer.id);
  assert.equal('note' in (await p.rules())[0], false);
});

test('a rule for the Maintainer says which loop goes by it, and only that loop does', async (t) => {
  const p = await project(t);
  await p.add(p.maintainer.id);
  const note = (await p.rules())[0].note!;
  assert.deepEqual(note, words('rule_other_loop', { person: 'Maintainer', loop: 'Look after' }));
  assert.equal(note.plain, 'Only the loop "Look after" goes by this rule, because Maintainer works there.');
  assert.match(note.tech, /Maintainer.*Look after/);
  assert.equal(p.pick(p.lookAfter)!.reason.code, 'assign_rule');
  assert.equal(p.pick(p.lookAfter)!.person.id, p.maintainer.id);
  assert.notEqual(p.pick(p.id)!.reason.code, 'assign_rule');
});

test('a rule for somebody in a checking loop says nothing is given by it, and neither loop goes by it', async (t) => {
  const p = await project(t);
  await p.add(p.tester.id);
  const note = (await p.rules())[0].note!;
  assert.equal(note.code, 'rule_no_loop');
  assert.equal(note.plain, `No work is given by this rule, because ${p.tester.name} only looks around and takes no tasks.`);
  for (const loop of [p.id, p.lookAfter]) assert.notEqual(p.pick(loop)!.reason.code, 'assign_rule');
});

test('the second person of a rule gives no note', async (t) => {
  const p = await project(t);
  await p.add(p.engineer.id, { thenPersonId: p.tester.id });
  assert.equal('note' in (await p.rules())[0], false);
});

test('the note follows the person to another loop and the loop\'s new name', async (t) => {
  const p = await project(t);
  await p.add(p.maintainer.id);
  assert.equal((await p.s.call('PATCH', `/api/project-loops/${p.lookAfter}`, { name: 'Repairs' })).status, 200);
  assert.match((await p.rules())[0].note!.plain, /"Repairs"/);
  p.s.db.prepare('UPDATE people SET loop_id=NULL WHERE id=?').run(p.maintainer.id);
  assert.equal('note' in (await p.rules())[0], false);
});

test('every code has both wordings, and the plain one holds no id, command, path or model name', () => {
  assert.deepEqual([...RULE_ROW_NOTE_CODES], ['rule_other_loop', 'rule_no_loop', 'rule_area_gone']);
  for (const code of RULE_ROW_NOTE_CODES) {
    const w = words(code, { person: 'Tester', loop: 'Look after', area: 'Payments' });
    assert.equal(w.code, code);
    assert.ok(w.tech.trim() && w.plain.trim(), code);
    assert.notEqual(w.tech, w.plain);
    assert.doesNotMatch(w.plain, /[0-9a-f]{8}-|npm |git |\/[a-z]+\/|\.ts\b|sonnet|opus|haiku|claude|gpt/i, code);
  }
});
