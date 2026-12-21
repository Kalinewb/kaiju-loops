import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../server/db.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { BUILTIN_PRESETS, PERSON_TEMPLATES } from '../shared/presets.ts';

const fresh = () => { const db = new DatabaseSync(':memory:'); migrate(db); return db; };
const rows = (db: DatabaseSync) => db.prepare('SELECT id, name, line, people, defaults, builtin FROM presets ORDER BY id').all();

test('a fresh database gets the seven built-in teams, with the same people', () => {
  const db = fresh();
  seedPresets(db);
  const got = rows(db) as any[];
  assert.equal(BUILTIN_PRESETS.length, 7);
  assert.deepEqual(got.map((r) => r.id), BUILTIN_PRESETS.map((p) => p.id).sort());
  for (const r of got) {
    const p = BUILTIN_PRESETS.find((x) => x.id === r.id)!;
    assert.equal(r.builtin, 1);
    assert.equal(r.name, p.name);
    assert.equal(r.line, p.line);
    assert.equal(r.defaults, '{}');
    assert.deepEqual(JSON.parse(r.people), p.people);
  }
});

test('seeding twice leaves seven rows and changes nothing', () => {
  const db = fresh();
  seedPresets(db);
  const before = rows(db);
  seedPresets(db);
  assert.deepEqual(rows(db), before);
  assert.equal(before.length, 7);
});

test('a row the owner edited keeps its name and people', () => {
  const db = fresh();
  seedPresets(db);
  db.prepare("UPDATE presets SET name = 'My crew', people = ? WHERE id = 'product-team'").run(JSON.stringify([{ template: 'engineer', count: 9 }]));
  seedPresets(db);
  const r = db.prepare("SELECT name, people FROM presets WHERE id = 'product-team'").get() as any;
  assert.equal(r.name, 'My crew');
  assert.deepEqual(JSON.parse(r.people), [{ template: 'engineer', count: 9 }]);
});

test('a missing built-in row is added again', () => {
  const db = fresh();
  seedPresets(db);
  db.prepare("DELETE FROM presets WHERE id = 'library'").run();
  seedPresets(db);
  assert.equal(rows(db).length, 7);
});

test('a team the owner made is not touched', () => {
  const db = fresh();
  db.prepare("INSERT INTO presets (id, name, line, people, defaults, builtin) VALUES ('mine', 'Mine', 'Mine only.', '[]', '{\"a\":1}', 0)").run();
  seedPresets(db);
  assert.deepEqual({ ...(db.prepare("SELECT id, name, line, people, defaults, builtin FROM presets WHERE id = 'mine'").get() as object) },
    { id: 'mine', name: 'Mine', line: 'Mine only.', people: '[]', defaults: '{"a":1}', builtin: 0 });
  assert.equal(rows(db).length, 8);
});

test('every person a seeded team names can be made from a template', () => {
  const db = fresh();
  seedPresets(db);
  for (const r of rows(db) as any[]) {
    for (const m of JSON.parse(r.people)) assert.ok(PERSON_TEMPLATES[m.template], `${r.id}: ${m.template}`);
  }
});
