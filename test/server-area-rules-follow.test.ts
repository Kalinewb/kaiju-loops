// The technical lines the rule form writes follow a renamed area, and removing an area says which rules no longer match.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseAssignee } from '../server/engine/assign.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';

async function server(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p1','N','Notch',1), ('p2','K','Kaiju',1)").run();
  s.db.prepare("INSERT INTO people (id, project_id, template, name) VALUES ('e1','p1','engineer','Engineer 1'), ('e2','p1','engineer','Engineer 2'), ('k1','p2','engineer','Engineer K')").run();
  const add = async (name: string, p = 'p1') => (await s.call('POST', `/api/projects/${p}/areas`, { name, globs: [`src/${name.replace(/ /g, '-')}/**`] })).json.id as string;
  const rule = (id: string, match: unknown, tech: string, p = 'p1', person = 'e2') =>
    s.db.prepare('INSERT INTO assign_rules (id, project_id, sort, match, person_id, label_tech, label_plain) VALUES (?,?,?,?,?,?,?)')
      .run(id, p, Number(id.replace(/\D/g, '')), typeof match === 'string' ? match : JSON.stringify(match), person, tech, 'Money goes to Engineer 2');
  const rules = () => (s.db.prepare('SELECT id, match, label_plain, label_tech FROM assign_rules ORDER BY id').all() as any[]).map((r) => ({ ...r }));
  const lines = () => Object.fromEntries(rules().map((r) => [r.id, r.label_tech]));
  const undo = (changeId: string) => s.call('POST', `/api/undo/${changeId}`);
  const taker = () => chooseAssignee(s.db, { id: 't', project_id: 'p1', kind: 'feature', title: 'x', files: '["src/Payments/card.ts"]', size: 'S', attempts_count: 0, assignee_person_id: null })!;
  return { ...s, add, rule, rules, lines, undo, taker };
}

test('after a rename the lines the form writes carry the new name, one Undo takes it back and the next brings it again', async (t) => {
  const s = await server(t);
  const id = await s.add('Payments');
  await s.add('Payments EU');
  s.rule('r1', { area: 'payments' }, 'area:Payments → Engineer 2 (Payments)');
  s.rule('r2', { area: 'Payments', size: 'S' }, 'area:Payments, size:S → Engineer 2');
  s.rule('r3', { kind: 'bug', area: 'Payments' }, 'kind:bug, area:Payments → Payments desk');
  s.rule('r4', { area: 'Payments' }, 'Money (area:Payments) → Engineer 2');
  s.rule('r5', { area: 'Payments EU' }, 'area:Payments EU → Engineer 2');
  const before = s.rules();
  const r = await s.call('PATCH', `/api/areas/${id}`, { name: 'Billing' });
  assert.equal(r.status, 200);
  assert.deepEqual(s.lines(), {
    r1: 'area:Billing → Engineer 2 (Payments)',
    r2: 'area:Billing, size:S → Engineer 2',
    r3: 'kind:bug, area:Billing → Payments desk',
    r4: 'Money (area:Payments) → Engineer 2',
    r5: 'area:Payments EU → Engineer 2',
  });
  assert.deepEqual(s.rules()[4], before[4]);
  const after = s.rules();
  const back = await s.undo(r.json.changeId);
  assert.equal(back.status, 200);
  assert.deepEqual(s.rules(), before);
  assert.equal((await s.undo(back.json.changeId)).status, 200);
  assert.deepEqual(s.rules(), after);
});

test('the reason for an assignment after a rename names the area by its new name', async (t) => {
  const s = await server(t);
  const id = await s.add('Payments');
  s.rule('r1', { area: 'Payments' }, 'area:Payments → Engineer 2');
  assert.equal((await s.call('PATCH', `/api/areas/${id}`, { name: 'Billing' })).status, 200);
  const { reason } = s.taker();
  const { tech } = words(reason.code, reason.params);
  assert.match(tech, /area:Billing → Engineer 2/);
  assert.doesNotMatch(tech, /payments/i);
});

test('removing an area says how many rules now match nothing, and Undo makes them match again', async (t) => {
  const base = 'Area removed. It no longer gets extra care.';
  const cases: [number, string][] = [
    [0, base],
    [1, `${base} 1 rule names it and matches nothing now.`],
    [2, `${base} 2 rules name it and match nothing now.`],
  ];
  for (const [n, plain] of cases) {
    const s = await server(t);
    const id = await s.add('Payments');
    await s.add('Payments', 'p2');
    for (let i = 1; i <= n; i++) s.rule(`r${i}`, { area: i === 1 ? 'Payments' : 'PAYMENTS' }, 'area:Payments → Engineer 2');
    s.rule('r7', { area: 'Payments' }, 'area:Payments → Engineer K', 'p2', 'k1');
    s.rule('r8', '{"area":"Payments","colour":"red"}', 'area:Payments → Engineer 2');
    s.rule('r9', { area: 'Login' }, 'area:Login → Engineer 2');
    const before = s.rules();
    const r = await s.call('DELETE', `/api/areas/${id}`);
    assert.equal(r.status, 200);
    assert.equal(r.json.note.plain, plain);
    assert.match(r.json.note.tech, new RegExp(`rules that name it: ${n}$`));
    assert.deepEqual(s.rules(), before);
    if (n === 0) continue;
    assert.notEqual(s.taker().person.id, 'e2');
    assert.equal((await s.undo(r.json.changeId)).status, 200);
    assert.equal(s.taker().person.id, 'e2');
  }
});
