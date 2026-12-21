// Sensitive areas: list, add, remove, and Undo. Each change is one undo line and one message to the screens.
import test from 'node:test';
import assert from 'node:assert/strict';
import { words } from '../shared/words.ts';
import type { WordCode } from '../shared/words.ts';
import { setup } from './helpers/server.ts';

async function server(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  const seen: unknown[] = [];
  s.hub.subscribe((e) => seen.push(e.message));
  s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p1','N','Notch',1), ('p2','K','Kaiju',1)").run();
  const areas = async (p = 'p1') => (await s.call('GET', `/api/projects/${p}/areas`)).json.areas as any[];
  const add = (body: unknown, p = 'p1') => s.call('POST', `/api/projects/${p}/areas`, body);
  return { ...s, seen, areas, add };
}

test('add then list returns the area with its globs, in the order added', async (t) => {
  const s = await server(t);
  const a = await s.add({ name: ' Payments ', globs: ['src/pay/**'] });
  assert.equal(a.status, 201);
  assert.ok(a.json.changeId);
  assert.equal(a.json.note.code, 'area_added');
  await s.add({ name: 'Login', globs: ['src/auth/**', 'config/tokens.json'] });
  assert.deepEqual(await s.areas(), [
    { id: a.json.id, name: 'Payments', globs: ['src/pay/**'] },
    { id: (await s.areas())[1].id, name: 'Login', globs: ['src/auth/**', 'config/tokens.json'] },
  ]);
  assert.deepEqual((await s.call('GET', '/api/projects/N/areas')).json.areas.map((x: any) => x.name), ['Payments', 'Login']);
  assert.equal((await s.call('GET', '/api/projects/nope/areas')).status, 404);
  assert.equal((await s.call('GET', '/api/projects/nope/areas')).json.code, 'refusal_project_gone');
  assert.deepEqual(s.seen, [{ topic: 'loops' }, { topic: 'loops' }]);
});

test('the same name in another case adds nothing', async (t) => {
  const s = await server(t);
  await s.add({ name: 'Payments', globs: ['src/pay'] });
  const again = await s.add({ name: 'PAYMENTS', globs: ['x'] });
  assert.equal(again.status, 201);
  assert.equal(again.json.changeId, null);
  assert.equal(again.json.note.code, 'area_same');
  assert.equal((await s.areas()).length, 1);
  assert.equal(s.seen.length, 1);
  assert.equal((await s.add({ name: 'PAYMENTS', globs: ['x'] }, 'p2')).json.note.code, 'area_added');
});

test('what cannot be an area is refused with its code and both wordings', async (t) => {
  const s = await server(t);
  const bad: [unknown, WordCode][] = [
    [{ name: '  ', globs: ['a'] }, 'area_no_name'],
    [{ name: 'x'.repeat(61), globs: ['a'] }, 'area_no_name'],
    [{ name: 'two\nlines', globs: ['a'] }, 'area_no_name'],
    [{ name: 'Ok' }, 'area_bad_paths'],
    [{ name: 'Ok', globs: [] }, 'area_bad_paths'],
    [{ name: 'Ok', globs: ['../x'] }, 'area_bad_paths'],
    [{ name: 'Ok', globs: 'src' }, 'area_bad_paths'],
    [{ name: 'Ok', globs: Array.from({ length: 21 }, (_, i) => `d${i}`) }, 'area_bad_paths'],
  ];
  for (const [body, code] of bad) {
    const r = await s.add(body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.json.code, code);
    assert.equal(r.json.tech, words(code).tech);
    assert.equal(r.json.error, words(code).plain);
    assert.notEqual(words(code).tech, words(code).plain);
  }
  assert.equal((await s.areas()).length, 0);
  assert.equal(s.seen.length, 0);
});

test('remove, Undo puts it back in place, Undo of the add removes it', async (t) => {
  const s = await server(t);
  const a = await s.add({ name: 'One', globs: ['a/**'] });
  const b = await s.add({ name: 'Two', globs: ['b', 'c'] });
  await s.add({ name: 'Three', globs: ['d'] });
  const before = await s.areas();
  const del = await s.call('DELETE', `/api/areas/${b.json.id}`);
  assert.equal(del.status, 200);
  assert.equal(del.json.note.code, 'area_removed');
  assert.deepEqual((await s.areas()).map((x) => x.name), ['One', 'Three']);
  assert.equal((await s.call('POST', `/api/undo/${del.json.changeId}`)).status, 200);
  assert.deepEqual(await s.areas(), before);
  assert.equal((await s.call('POST', `/api/undo/${a.json.changeId}`)).status, 200);
  assert.deepEqual((await s.areas()).map((x) => x.name), ['Two', 'Three']);
  const gone = await s.call('DELETE', '/api/areas/nope');
  assert.equal(gone.status, 404);
  assert.equal(gone.json.code, 'refusal_area_gone');
  assert.equal(s.seen.length, 3 + 3);
});

test('an area of one project is never listed under another', async (t) => {
  const s = await server(t);
  await s.add({ name: 'Mine', globs: ['a'] });
  await s.add({ name: 'Theirs', globs: ['b'] }, 'p2');
  assert.deepEqual((await s.areas('p1')).map((x) => x.name), ['Mine']);
  assert.deepEqual((await s.areas('p2')).map((x) => x.name), ['Theirs']);
});
