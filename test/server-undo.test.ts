import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { UNDO_ALREADY, UNDO_CHANGED_SINCE, UNDO_NOT_FOUND, UNDO_UNKNOWN_TABLE, record, registerUndoable, undo } from '../server/changes.ts';
import type { Row } from '../server/changes.ts';
import { openDb } from '../server/db.ts';
import { setup } from './helpers/server.ts';

const lines = (db: DatabaseSync) => db.prepare('SELECT count(*) AS n FROM changes').get()!.n as number;

test('undoing a change to the preferences puts them back, and says so to the open screens', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const changed = await s.call('PATCH', '/api/me/prefs', { mode: 'advanced', setup: 'guided' });
  assert.equal(changed.json.mode, 'advanced');
  const seen: unknown[] = [];
  s.hub.subscribe((e) => seen.push(e.message));
  const r = await s.call('POST', `/api/undo/${changed.headers.get('x-change-id')}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.deepEqual((await s.call('GET', '/api/me')).json, { user: { id: 'owner', name: 'Owner' }, mode: 'simple', setup: 'guided' });
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM prefs').get()!.n, 0, 'back to never chosen, not to a stored default');
  assert.deepEqual(seen, [{ topic: 'prefs' }]);
});

test('an undo is itself a change: undoing it does the change again', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const changed = await s.call('PATCH', '/api/me/prefs', { mode: 'advanced' });
  const undone = await s.call('POST', `/api/undo/${changed.headers.get('x-change-id')}`);
  assert.equal((await s.call('GET', '/api/me')).json.mode, 'simple');
  const again = await s.call('POST', `/api/undo/${undone.json.changeId}`);
  assert.equal(again.status, 200);
  assert.equal((await s.call('GET', '/api/me')).json.mode, 'advanced');
  assert.equal(undone.headers.get('x-change-id'), undone.json.changeId);
});

test('the same change is not undone twice', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const id = (await s.call('PATCH', '/api/me/prefs', { mode: 'advanced' })).headers.get('x-change-id');
  assert.equal((await s.call('POST', `/api/undo/${id}`)).status, 200);
  const second = await s.call('POST', `/api/undo/${id}`);
  assert.equal(second.status, 409);
  assert.equal(second.json.error, UNDO_ALREADY);
});

test('a change is refused in plain words when the row changed since, and nothing is lost', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const first = (await s.call('PATCH', '/api/me/prefs', { mode: 'advanced' })).headers.get('x-change-id');
  const second = (await s.call('PATCH', '/api/me/prefs', { setup: 'guided' })).headers.get('x-change-id');
  const refused = await s.call('POST', `/api/undo/${first}`);
  assert.equal(refused.status, 409);
  assert.equal(refused.json.error, UNDO_CHANGED_SINCE);
  assert.deepEqual((await s.call('GET', '/api/me')).json, { user: { id: 'owner', name: 'Owner' }, mode: 'advanced', setup: 'guided' });
  // in the other order it works
  assert.equal((await s.call('POST', `/api/undo/${second}`)).status, 200);
  assert.equal((await s.call('POST', `/api/undo/${first}`)).status, 200);
  assert.equal((await s.call('GET', '/api/me')).json.mode, 'simple');
});

test('an unknown change says there is nothing to undo', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const r = await s.call('POST', '/api/undo/not-a-change');
  assert.equal(r.status, 404);
  assert.equal(r.json.error, UNDO_NOT_FOUND);
});

test('undo needs a login, and an operate token (not a read token)', async (t) => {
  const s = setup(); t.after(s.close);
  const read = await s.makeToken('read'), operate = await s.makeToken('operate', 'Phone');
  const id = (await s.call('PATCH', '/api/me/prefs', { mode: 'advanced' })).headers.get('x-change-id');
  assert.equal((await s.raw(`/api/undo/${id}`, { method: 'POST' })).status, 401);
  assert.equal((await s.withToken(read, 'POST', `/api/undo/${id}`)).status, 403);
  assert.equal((await s.withToken(operate, 'POST', `/api/undo/${id}`)).status, 200);
  const line = s.db.prepare('SELECT actor, via FROM changes WHERE undone_by IS NULL ORDER BY at DESC, rowid DESC LIMIT 1').get() as Record<string, string>;
  assert.deepEqual({ ...line }, { actor: 'token', via: 'Phone (operate token)' });
});

// ---- the mechanism itself, with a table of its own ----

function thingsTable(db: DatabaseSync) {
  db.exec('CREATE TABLE things (id TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER NOT NULL)');
  registerUndoable('things', {
    read: (d, id) => (d.prepare('SELECT name, size FROM things WHERE id=?').get(id) as Row | undefined) ? { ...(d.prepare('SELECT name, size FROM things WHERE id=?').get(id) as Row) } : null,
    write(d, id, row) {
      if (row === null) d.prepare('DELETE FROM things WHERE id=?').run(id);
      else d.prepare('INSERT INTO things (id, name, size) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, size=excluded.size').run(id, String(row.name), Number(row.size));
    },
  });
}
const by = { actor: 'owner', via: 'login' };
const make = (db: DatabaseSync, id: string, name: string, size: number) => {
  db.prepare('INSERT INTO things (id, name, size) VALUES (?,?,?)').run(id, name, size);
  return record(db, { ...by, table: 'things', rowId: id, before: null, after: { name, size } });
};

test('record() writes the line and undo() restores `before`: a change, a creation and a deletion', () => {
  const db = openDb(':memory:'); thingsTable(db);
  // a creation is undone by removing the row
  const created = make(db, 'a', 'Anvil', 5);
  assert.equal(undo(db, created, by).table, 'things');
  assert.equal(db.prepare('SELECT count(*) AS n FROM things').get()!.n, 0);
  // a change is undone by restoring the old values
  make(db, 'b', 'Brick', 1);
  db.prepare("UPDATE things SET size=9 WHERE id='b'").run();
  const changed = record(db, { ...by, table: 'things', rowId: 'b', before: { name: 'Brick', size: 1 }, after: { name: 'Brick', size: 9 } });
  undo(db, changed, by);
  assert.deepEqual({ ...db.prepare("SELECT name, size FROM things WHERE id='b'").get() }, { name: 'Brick', size: 1 });
  // a deletion is undone by bringing the row back
  db.prepare("DELETE FROM things WHERE id='b'").run();
  const deleted = record(db, { ...by, table: 'things', rowId: 'b', before: { name: 'Brick', size: 1 }, after: null });
  undo(db, deleted, by);
  assert.deepEqual({ ...db.prepare("SELECT name, size FROM things WHERE id='b'").get() }, { name: 'Brick', size: 1 });
  db.close();
});

test('record() keeps who did it, how, when and what the row was', () => {
  const db = openDb(':memory:'); thingsTable(db);
  const id = make(db, 'c', 'Cog', 2);
  const row = db.prepare('SELECT * FROM changes WHERE id=?').get(id) as Record<string, unknown>;
  assert.equal(row.actor, 'owner'); assert.equal(row.via, 'login'); assert.equal(row.table_name, 'things'); assert.equal(row.row_id, 'c');
  assert.equal(row.before, null); assert.equal(row.after, '{"name":"Cog","size":2}');
  assert.ok(typeof row.at === 'number' && Math.abs((row.at as number) - Date.now()) < 5000);
  assert.equal(row.undone_by, null);
  db.close();
});

test('undo refuses when the row differs from what the change left, whatever the key order', () => {
  const db = openDb(':memory:'); thingsTable(db);
  const id = record(db, { ...by, table: 'things', rowId: 'x', before: null, after: { size: 1, name: 'X' } });
  db.prepare("INSERT INTO things (id, name, size) VALUES ('x','X',1)").run();
  undo(db, id, by); // same values in another key order: fine
  const again = record(db, { ...by, table: 'things', rowId: 'x', before: null, after: { name: 'X', size: 1 } });
  db.prepare("INSERT INTO things (id, name, size) VALUES ('x','X',2)").run();
  assert.throws(() => undo(db, again, by), (e: any) => e.status === 409 && e.message === UNDO_CHANGED_SINCE);
  db.close();
});

test('a table that was never made undoable cannot be undone, and nothing happens', () => {
  const db = openDb(':memory:');
  const id = record(db, { ...by, table: 'unheard_of', rowId: '1', before: null, after: { a: 1 } });
  assert.throws(() => undo(db, id, by), (e: any) => e.status === 409 && e.message === UNDO_UNKNOWN_TABLE);
  assert.equal(lines(db), 1);
  db.close();
});

test('an undo that fails half way changes nothing and writes no line', () => {
  const db = openDb(':memory:');
  let broken = false;
  registerUndoable('flaky', {
    read: () => ({ v: 2 }),
    write(d) { d.exec("INSERT INTO settings (key, value) VALUES ('half', 'done')"); if (broken) throw new Error('disk full'); },
  });
  const id = record(db, { ...by, table: 'flaky', rowId: 'r', before: { v: 1 }, after: { v: 2 } });
  broken = true;
  assert.throws(() => undo(db, id, by), /disk full/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM settings WHERE key='half'").get()!.n, 0);
  assert.equal(lines(db), 1);
  assert.equal(db.prepare('SELECT undone_by FROM changes WHERE id=?').get(id)!.undone_by, null);
  broken = false;
  undo(db, id, by);
  assert.equal(lines(db), 2);
  db.close();
});
