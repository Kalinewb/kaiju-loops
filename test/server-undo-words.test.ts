import test from 'node:test';
import assert from 'node:assert/strict';
import { UNDO_ALREADY, UNDO_CHANGED_SINCE, UNDO_NOT_FOUND, UNDO_UNKNOWN_TABLE, record, registerUndoable, undo } from '../server/changes.ts';
import { openDb } from '../server/db.ts';
import { UNDO_CODES, isWordCode, words } from '../shared/words.ts';

const by = { actor: 'owner', via: 'login' };
const constants: Record<string, string> = { undo_not_found: UNDO_NOT_FOUND, undo_already: UNDO_ALREADY, undo_changed_since: UNDO_CHANGED_SINCE, undo_unknown_table: UNDO_UNKNOWN_TABLE };

test('the four Undo refusals are word codes with different, non-empty wordings', () => {
  assert.deepEqual([...UNDO_CODES], Object.keys(constants));
  for (const code of UNDO_CODES) {
    assert.ok(isWordCode(code), code);
    const w = words(code, { table: 'things' });
    assert.ok(w.tech.length > 0 && w.plain.length > 0);
    assert.notEqual(w.tech, w.plain);
    assert.ok(w.tech.includes('things'), 'the technical wording takes the table name');
    assert.doesNotMatch(w.plain, /things|table|\/|\b[0-9a-f]{8}-[0-9a-f]{4}\b|\b\d{3,}\b/i);
    assert.doesNotMatch(words(code).plain, /table/i);
  }
});

test('each exported refusal is the plain wording of its code', () => {
  for (const code of UNDO_CODES) assert.equal(constants[code], words(code).plain);
});

test('undo still answers the same status and message for each refusal', () => {
  const db = openDb(':memory:');
  db.exec('CREATE TABLE things (id TEXT PRIMARY KEY, name TEXT)');
  registerUndoable('things_w', {
    read: (d, id) => (d.prepare('SELECT id, name FROM things WHERE id=?').get(id) as any) ?? null,
    write: (d, id, row) => { d.prepare('DELETE FROM things WHERE id=?').run(id); if (row) d.prepare('INSERT INTO things (id, name) VALUES (?,?)').run(id, String(row.name)); },
  });
  const refused = (id: string, status: number, message: string) => assert.throws(() => undo(db, id, by), (e: any) => e.status === status && e.message === message);
  refused('no-such-change', 404, UNDO_NOT_FOUND);
  const a = record(db, { ...by, table: 'things_w', rowId: 'x', before: null, after: { id: 'x', name: 'X' } });
  db.prepare("INSERT INTO things (id, name) VALUES ('x','X')").run();
  undo(db, a, by);
  refused(a, 409, UNDO_ALREADY);
  const b = record(db, { ...by, table: 'things_w', rowId: 'y', before: null, after: { id: 'y', name: 'Y' } });
  db.prepare("INSERT INTO things (id, name) VALUES ('y','other')").run();
  refused(b, 409, UNDO_CHANGED_SINCE);
  const c = record(db, { ...by, table: 'unheard_of', rowId: '1', before: null, after: { a: 1 } });
  refused(c, 409, UNDO_UNKNOWN_TABLE);
  db.close();
});
