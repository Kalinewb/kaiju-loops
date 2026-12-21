// The six refusals of the "Who gets what" rule form: a status, a code, a technical and a plain wording; nothing is written.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RULES_FORM_REFUSAL_CODES, words } from '../shared/words.ts';
import type { WordParams } from '../shared/words.ts';
import { joinMachine, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

type Code = (typeof RULES_FORM_REFUSAL_CODES)[number];
const count = (s: ReturnType<typeof setup>, table: 'assign_rules' | 'changes') => one<{ n: number }>(s.db, `SELECT COUNT(*) AS n FROM ${table}`).n;

async function start(t: { after(fn: () => void): void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  seedProject(s.db, joinMachine(s.db).machine_id);
  s.db.prepare('INSERT INTO projects (id, key, name, created_at) VALUES (?,?,?,?)').run('p2', 'K', 'Kaiju', 1);
  const add = s.db.prepare('INSERT INTO people (id, project_id, template, name) VALUES (?,?,?,?)');
  add.run('e1', 'p1', 'engineer', 'Engineer 1'); add.run('x1', 'p2', 'engineer', 'Other');
  return s;
}
const good = { match: { area: 'a' }, personId: 'e1', labelTech: 't', labelPlain: 'p' };

async function refused(s: Awaited<ReturnType<typeof start>>, code: Code, send: () => Promise<{ status: number; json: any }>, params?: WordParams) {
  const rules = count(s, 'assign_rules'), changes = count(s, 'changes');
  const r = await send();
  const w = words(code, params);
  assert.equal(r.status, 400);
  assert.equal(r.json.code, code);
  assert.equal(r.json.tech, w.tech);
  assert.equal(r.json.error, w.plain);
  assert.equal(count(s, 'assign_rules'), rules);
  assert.equal(count(s, 'changes'), changes);
}

test('every rule-form refusal code has both wordings, and the plain one has no slash between letters', () => {
  for (const code of RULES_FORM_REFUSAL_CODES) {
    const w = words(code, { n: 3 });
    assert.ok(w.tech && w.plain && w.tech !== w.plain, code);
    assert.ok(!/[A-Za-z]\/[A-Za-z]/.test(w.plain), code);
    assert.ok(w.plain.endsWith('Nothing was changed.'), code);
  }
});

test('each refusal is reached through a real route', async (t) => {
  const s = await start(t);
  const post = (body: object) => () => s.call('POST', '/api/projects/p1/rules', body);
  const covered = new Set<Code>();
  const check = async (code: Code, send: () => Promise<{ status: number; json: any }>, params?: WordParams) => { await refused(s, code, send, params); covered.add(code); };
  await check('rule_no_wording', post({ ...good, labelTech: '  ' }));
  await check('rule_person_elsewhere', post({ ...good, personId: 'x1' }));
  await check('rule_bad_match', post({ ...good, match: [] }));
  await check('rule_no_person', post({ ...good, personId: '' }));
  await check('rule_bad_tier', post({ ...good, tier: 'huge' }));
  for (const n of ['a', 'b', 'c']) assert.equal((await s.call('POST', '/api/projects/p1/rules', { ...good, labelPlain: n })).status, 201);
  const id = (await s.call('GET', '/api/projects/p1/rules')).json.rules[0].id;
  const changesBefore = count(s, 'changes');
  const r = await s.call('POST', `/api/rules/${id}/move`, { to: 9 });
  assert.match(r.json.error, /from 1 to 3\./);
  assert.equal(count(s, 'changes'), changesBefore);
  await check('rule_bad_place', () => s.call('POST', `/api/rules/${id}/move`, { to: 0 }), { n: 3 });
  assert.deepEqual([...covered].sort(), [...RULES_FORM_REFUSAL_CODES].sort());
});
