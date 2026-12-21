import test from 'node:test';
import assert from 'node:assert/strict';
import { record, registerUndoable, undo } from '../server/changes.ts';
import { openDb } from '../server/db.ts';
import { words } from '../shared/words.ts';
import type { WordCode } from '../shared/words.ts';
import { setup } from './helpers/server.ts';

const by = { actor: 'owner', via: 'login' };

test('undo() carries the code and the technical wording of each refusal', () => {
  const db = openDb(':memory:');
  db.exec('CREATE TABLE things (id TEXT PRIMARY KEY, name TEXT)');
  registerUndoable('things_c', {
    read: (d, id) => (d.prepare('SELECT id, name FROM things WHERE id=?').get(id) as any) ?? null,
    write: (d, id, row) => { d.prepare('DELETE FROM things WHERE id=?').run(id); if (row) d.prepare('INSERT INTO things (id, name) VALUES (?,?)').run(id, String(row.name)); },
  });
  const refused = (id: string, status: number, code: WordCode, table?: string) => assert.throws(() => undo(db, id, by), (e: any) => {
    assert.equal(e.status, status);
    assert.equal(e.message, words(code).plain);
    assert.equal(e.extra.code, code);
    if (table) assert.ok(e.extra.tech.includes(table), e.extra.tech);
    assert.equal(e.extra.tech, words(code, table ? { table } : {}).tech);
    return true;
  });
  refused('no-such-change', 404, 'undo_not_found');
  const a = record(db, { ...by, table: 'things_c', rowId: 'x', before: null, after: { id: 'x', name: 'X' } });
  db.prepare("INSERT INTO things (id, name) VALUES ('x','X')").run();
  undo(db, a, by);
  refused(a, 409, 'undo_already', 'things_c');
  const b = record(db, { ...by, table: 'things_c', rowId: 'y', before: null, after: { id: 'y', name: 'Y' } });
  db.prepare("INSERT INTO things (id, name) VALUES ('y','other')").run();
  refused(b, 409, 'undo_changed_since', 'things_c');
  const c = record(db, { ...by, table: 'unheard_of', rowId: '1', before: null, after: { a: 1 } });
  refused(c, 409, 'undo_unknown_table', 'unheard_of');
  db.close();
});

test('the answer to a refused Undo has error, code and tech', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const check = (r: { status: number; json: any }, status: number, code: WordCode, table?: string) => {
    assert.equal(r.status, status);
    assert.equal(r.json.error, words(code).plain);
    assert.equal(r.json.code, code);
    assert.equal(r.json.tech, words(code, table ? { table } : {}).tech);
    if (table) {
      assert.ok(r.json.tech.includes(table));
      assert.ok(!r.json.error.includes(table), 'the plain text has no table name');
    }
  };
  check(await s.call('POST', '/api/undo/not-a-change'), 404, 'undo_not_found');
  const id = (await s.call('PATCH', '/api/me/prefs', { mode: 'advanced' })).headers.get('x-change-id');
  const table = (s.db.prepare('SELECT table_name FROM changes WHERE id=?').get(id) as any).table_name as string;
  assert.equal((await s.call('POST', `/api/undo/${id}`)).status, 200);
  check(await s.call('POST', `/api/undo/${id}`), 409, 'undo_already', table);
  const first = (await s.call('PATCH', '/api/me/prefs', { mode: 'simple' })).headers.get('x-change-id');
  await s.call('PATCH', '/api/me/prefs', { setup: 'guided' });
  check(await s.call('POST', `/api/undo/${first}`), 409, 'undo_changed_since', table);
});
