// Correcting a sensitive area: its name and files, the rules that name it, and one Undo for all of it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseAssignee } from '../server/engine/assign.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';

async function server(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  const seen: unknown[] = [];
  s.hub.subscribe((e) => seen.push(e.message));
  s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p1','N','Notch',1), ('p2','K','Kaiju',1)").run();
  s.db.prepare("INSERT INTO people (id, project_id, template, name) VALUES ('e1','p1','engineer','Engineer 1'), ('e2','p1','engineer','Engineer 2'), ('k1','p2','engineer','Engineer K')").run();
  const areas = async (p = 'p1') => (await s.call('GET', `/api/projects/${p}/areas`)).json.areas as any[];
  const add = async (name: string, globs: string[], p = 'p1') => (await s.call('POST', `/api/projects/${p}/areas`, { name, globs })).json.id as string;
  const patch = (id: string, body: unknown) => s.call('PATCH', `/api/areas/${id}`, body);
  const undo = (changeId: string) => s.call('POST', `/api/undo/${changeId}`);
  const rule = (id: string, match: unknown, plain: string, tech = plain, p = 'p1', person = 'e2') =>
    s.db.prepare('INSERT INTO assign_rules (id, project_id, sort, match, person_id, label_tech, label_plain) VALUES (?,?,?,?,?,?,?)')
      .run(id, p, Number(id.replace(/\D/g, '')), typeof match === 'string' ? match : JSON.stringify(match), person, tech, plain);
  const rules = () => (s.db.prepare('SELECT id, match, label_plain, label_tech FROM assign_rules ORDER BY id').all() as any[]).map((r) => ({ ...r }));
  const lines = () => (s.db.prepare('SELECT count(*) AS n FROM changes').get() as { n: number }).n;
  const everything = async () => ({ areas: await areas(), other: await areas('p2'), rules: rules(), lines: lines(), messages: seen.length });
  return { ...s, seen, areas, add, patch, undo, rule, rules, lines, everything };
}

test('a name, files, or both are stored, the order stays, with one line and one message', async (t) => {
  const s = await server(t);
  await s.add('One', ['a']);
  const two = await s.add('Two', ['b']);
  await s.add('Three', ['c']);
  const cases: [Record<string, unknown>, string, string[]][] = [
    [{ name: ' Second ' }, 'Second', ['b']],
    [{ globs: ['b2/**', 'b3'] }, 'Second', ['b2/**', 'b3']],
    [{ name: 'Both', globs: ['d'] }, 'Both', ['d']],
  ];
  for (const [body, name, globs] of cases) {
    const lines = s.lines(), messages = s.seen.length;
    const r = await s.patch(two, body);
    assert.equal(r.status, 200);
    assert.ok(r.json.changeId);
    assert.equal(r.headers.get('x-change-id'), r.json.changeId);
    assert.equal(r.json.note.code, 'area_changed');
    assert.equal(r.json.note.plain, 'Area changed.');
    assert.equal(s.lines(), lines + 1);
    assert.deepEqual(s.seen.slice(messages), [{ topic: 'loops' }]);
    assert.deepEqual((await s.areas()).map((a) => a.name), ['One', name, 'Three']);
    assert.deepEqual((await s.areas())[1], { id: two, name, globs });
  }
});

test('what cannot be changed is refused and changes nothing', async (t) => {
  const s = await server(t);
  const pay = await s.add('Payments', ['pay']);
  await s.add('Login', ['auth']);
  await s.add('Search', ['find'], 'p2');
  s.rule('r1', { area: 'Payments' }, 'Work in Payments → Engineer 2');
  const before = await s.everything();
  const bad: [string, unknown, number, string][] = [
    ['nope', { name: 'X' }, 404, 'refusal_area_gone'],
    [pay, { name: '  ' }, 400, 'area_no_name'],
    [pay, { name: null }, 400, 'area_no_name'],
    [pay, { name: 'Money', globs: [] }, 400, 'area_bad_paths'],
    [pay, { globs: ['../x'] }, 400, 'area_bad_paths'],
    [pay, { name: 'LOGIN' }, 409, 'area_name_taken'],
    [pay, { name: ' login ', globs: ['z'] }, 409, 'area_name_taken'],
  ];
  for (const [id, body, status, code] of bad) {
    const r = await s.patch(id, body);
    assert.equal(r.status, status, JSON.stringify(body));
    assert.equal(r.json.code, code);
    assert.deepEqual(await s.everything(), before);
  }
  assert.equal(words('area_name_taken').plain, 'There is already an area with this name. Choose another name. Nothing was changed.');
  assert.equal((await s.patch(pay, { name: 'Search' })).status, 200); // another project's name is fine
});

test('letter case alone can be changed, and sending what is stored writes nothing', async (t) => {
  const s = await server(t);
  const id = await s.add('payments', ['pay']);
  s.rule('r1', { area: 'payments' }, 'Work in payments → Engineer 2');
  const r = await s.patch(id, { name: 'Payments' });
  assert.equal(r.status, 200);
  assert.equal(r.json.note.plain, 'Area changed. 1 rule that names it was changed too.');
  assert.deepEqual(s.rules()[0], { id: 'r1', match: '{"area":"Payments"}', label_plain: 'Work in Payments → Engineer 2', label_tech: 'Work in Payments → Engineer 2' });
  const before = await s.everything();
  for (const body of [{}, { name: 'Payments' }, { globs: ['pay'] }, { name: ' Payments ', globs: ['pay'] }]) {
    const same = await s.patch(id, body);
    assert.equal(same.status, 200);
    assert.equal(same.json.changeId, null);
    assert.equal(same.json.note.code, 'area_unchanged');
    assert.equal(same.json.note.plain, 'That is saved already, so nothing was changed.');
    assert.equal(same.headers.get('x-change-id'), null);
  }
  assert.deepEqual(await s.everything(), before);
});

/** An area with four rules that do and do not follow it. */
async function followed(t: { after: (f: () => void) => void }) {
  const s = await server(t);
  const id = await s.add('Payments', ['src/pay/**']);
  await s.add('Payments', ['src/pay/**'], 'p2');
  s.rule('r1', { area: ' PAYMENTS ', size: 'S' }, 'Work in Payments → Engineer 2', 'Work in Payments → Engineer 2');
  s.rule('r2', { area: 'payments' }, 'Money goes to Engineer 2', 'area:Payments → Engineer 2');
  s.rule('r3', { area: 'Login' }, 'Work in Payments → Engineer 2');
  s.rule('r4', { area: 'Payments' }, 'Work in Payments → Engineer K', 'Work in Payments → Engineer K', 'p2', 'k1');
  return { ...s, id };
}
const taker = (s: Awaited<ReturnType<typeof followed>>) =>
  chooseAssignee(s.db, { id: 't', project_id: 'p1', kind: 'feature', title: 'x', files: '["src/pay/card.ts"]', size: 'S', attempts_count: 0, assignee_person_id: null });

test('after a rename the rules of the area still decide who gets its work', async (t) => {
  const s = await followed(t);
  assert.equal(taker(s)!.person.id, 'e2');
  const others = s.rules().slice(2);
  const r = await s.patch(s.id, { name: 'Billing' });
  assert.equal(r.json.note.plain, 'Area changed. 2 rules that name it were changed too.');
  const chosen = taker(s)!;
  assert.equal(chosen.person.id, 'e2');
  assert.equal(chosen.reason.code, 'assign_rule');
  assert.match(String(chosen.reason.params!.label), /^Work in Billing → Engineer 2\./);
  assert.deepEqual(s.rules(), [
    { id: 'r1', match: '{"area":"Billing","size":"S"}', label_plain: 'Work in Billing → Engineer 2', label_tech: 'Work in Billing → Engineer 2' },
    { id: 'r2', match: '{"area":"Billing"}', label_plain: 'Money goes to Engineer 2', label_tech: 'area:Payments → Engineer 2' },
    ...others,
  ]);
  assert.deepEqual((await s.areas('p2')).map((a) => a.name), ['Payments']);
});

test('Undo puts the area and its rules back, and Undo of that brings the change again', async (t) => {
  const s = await followed(t);
  const before = { areas: await s.areas(), rules: s.rules() };
  const r = await s.patch(s.id, { name: 'Billing', globs: ['src/bill/**'] });
  const after = { areas: await s.areas(), rules: s.rules() };
  const messages = s.seen.length;
  const back = await s.undo(r.json.changeId);
  assert.equal(back.status, 200);
  assert.deepEqual({ areas: await s.areas(), rules: s.rules() }, before);
  assert.deepEqual(s.seen.slice(messages), [{ topic: 'loops' }]);
  assert.equal((await s.undo(back.json.changeId)).status, 200);
  assert.deepEqual({ areas: await s.areas(), rules: s.rules() }, after);
});

test('Undo is refused, with nothing changed, when it would lose something newer', async (t) => {
  const cases: [string, (s: Awaited<ReturnType<typeof followed>>) => Promise<unknown>, string][] = [
    ['a followed rule was edited', (s) => s.call('PATCH', '/api/rules/r2', { labelPlain: 'Newer words' }), 'undo_changed_since'],
    ['a followed rule was removed', (s) => s.call('DELETE', '/api/rules/r1'), 'undo_changed_since'],
    ['the area was removed', (s) => s.call('DELETE', `/api/areas/${s.id}`), 'undo_changed_since'],
    ['the old name was taken', (s) => s.add('PAYMENTS', ['other']), 'area_name_taken'],
  ];
  for (const [what, then, code] of cases) {
    const s = await followed(t);
    const r = await s.patch(s.id, { name: 'Billing' });
    await then(s);
    const before = await s.everything();
    const back = await s.undo(r.json.changeId);
    assert.equal(back.status, 409, what);
    assert.equal(back.json.code, code, what);
    assert.deepEqual(await s.everything(), before, what);
  }
});

test('a rule whose match cannot be read is left alone', async (t) => {
  const s = await server(t);
  const id = await s.add('Payments', ['pay']);
  const unreadable = ['null', '[1]', '{"area":5}', '{"area":"Payments","colour":"red"}'];
  unreadable.forEach((match, i) => s.rule(`r${i + 1}`, match, 'Work in Payments → Engineer 2'));
  const before = s.rules();
  const r = await s.patch(id, { name: 'Billing' });
  assert.equal(r.status, 200);
  assert.equal(r.json.note.plain, 'Area changed.');
  assert.deepEqual(s.rules(), before);
  assert.equal((await s.undo(r.json.changeId)).status, 200);
});
