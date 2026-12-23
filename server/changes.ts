// The undo log. Every change a person or a token makes to a row is recorded with what the row was before and after,
// so that "Undo" can put it back. Undo is itself a change, so an undo can be undone again.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { StreamMessage } from '../shared/api.ts';
import { OWNER_ID } from './auth.ts';
import { transaction } from './db.ts';
import { refusal } from './http/refusal.ts';
import { words } from '../shared/words.ts';

export type Row = Record<string, unknown>;

/** Who did it and how: `actor` is "owner" or "token", `via` is "login" or the token's name and level. */
export interface ChangeInput {
  actor: string;
  via: string;
  table: string;
  rowId: string;
  before: Row | null;
  after: Row | null;
}

/** A recorded change, as a table's `needs` is shown it: who made it, and the row before and after. */
export interface Recorded { actor: string; via: string; before: Row | null; after: Row | null }

/**
 * How one table reads and writes its rows for Undo. A table's `rowId` and row shape are whatever the table's own
 * route records; `read` must give the same shape that was recorded, or null when the row is not there. A table whose
 * changes record more than one shape gets the recorded `after` row as a third argument, to read the same shape as it.
 * `write` gets the data folder last, when the caller of undo() gave one, for a table that also keeps something in a file.
 */
export interface Undoable {
  read(db: DatabaseSync, rowId: string, recorded?: Row | null): Row | null;
  write(db: DatabaseSync, rowId: string, row: Row | null, dataDir?: string): void;
  /** The screens to tell, after an undo, that something changed. */
  topic?: StreamMessage['topic'];
  /** Further screens to tell after the main topic, when one change also touches what another screen shows. */
  also?: StreamMessage['topic'][];
  /**
   * Set when making these changes takes more than an "operate" token: taking one back or redoing it takes the same.
   * A function, for a table where only some do: it is asked whether this change, for whoever asks now, needs "full".
   */
  needs?: 'full' | ((change: Recorded, asker: { actor: string; via: string }) => boolean);
}

const tables = new Map<string, Undoable>();
/** Makes a table undoable. A route's table registers itself once, when its module loads. */
export function registerUndoable(table: string, how: Undoable): void { tables.set(table, how); }
export function undoableTopic(table: string): StreamMessage['topic'] | undefined { return tables.get(table)?.topic; }

export function undoableAlso(table: string): StreamMessage['topic'][] { return tables.get(table)?.also ?? []; }

export const UNDO_NOT_FOUND = words('undo_not_found').plain;
export const UNDO_ALREADY = words('undo_already').plain;
export const UNDO_CHANGED_SINCE = words('undo_changed_since').plain;
export const UNDO_UNKNOWN_TABLE = words('undo_unknown_table').plain;

const text = (row: Row | null) => (row === null ? null : JSON.stringify(row));
/** Key order never matters when two rows are compared. */
const same = (a: Row | null, b: Row | null) => canonical(a) === canonical(b);
function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  const o = v as Row;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
}

/** Writes one line of the log and returns its id. Call it in the same transaction as the change itself. */
export function record(db: DatabaseSync, c: ChangeInput): string {
  const id = randomUUID();
  db.prepare('INSERT INTO changes (id, at, actor, via, table_name, row_id, before, after) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, Date.now(), c.actor, c.via, c.table, c.rowId, text(c.before), text(c.after));
  return id;
}

interface ChangeRow { id: string; actor: string; via: string; table_name: string; row_id: string; before: string | null; after: string | null; undone_by: string | null }
const parse = (s: string | null): Row | null => (s === null ? null : JSON.parse(s) as Row);

/**
 * The lines of one row whose change still stands, newest first: not the ones an Undo has taken back, nor the Undo's own
 * lines. A change that was undone and then redone stands again.
 */
export function standingLines(db: DatabaseSync, table: string, rowId: string): { before: string | null; after: string | null }[] {
  const lines = db.prepare('SELECT id, before, after, undone_by FROM changes WHERE table_name=? AND row_id=? ORDER BY rowid DESC')
    .all(table, rowId) as Pick<ChangeRow, 'id' | 'before' | 'after' | 'undone_by'>[];
  const took = new Map(lines.filter((l) => l.undone_by !== null).map((l) => [l.undone_by!, l.id])); // Undo line -> what it took back
  return lines.filter((l) => {
    if (l.undone_by !== null) return false;
    let undos = 0;
    for (let id = took.get(l.id); id !== undefined; id = took.get(id)) undos++;
    return undos % 2 === 0; // an odd number: this line only takes a change back
  });
}

/**
 * Puts the row back as it was before the change. Refuses, in plain words, when the change was already undone or
 * the row has changed since (undoing it then would lose the newer change). Returns the id of the new log line.
 * `scope` is the level of whoever asks over the API (`owner` for a login): a change that needs a full token, as its
 * table says, is refused to any other level. Calls from inside the server give no scope. The log never holds it, nor
 * `dataDir`, the data folder that is handed to the table's write.
 */
export function undo(db: DatabaseSync, changeId: string, by: { actor: string; via: string; scope?: string } = { actor: 'owner', via: 'login' }, dataDir?: string): { changeId: string; table: string } {
  const { scope, ...who } = by;
  return transaction(db, () => {
    const c = db.prepare('SELECT * FROM changes WHERE id=?').get(changeId) as ChangeRow | undefined;
    if (!c) throw refusal(404, 'undo_not_found');
    const how = tables.get(c.table_name);
    const weaker = scope !== undefined && scope !== 'owner' && scope !== 'full';
    const needs = how?.needs;
    if (weaker && (typeof needs === 'function' ? needs({ actor: c.actor, via: c.via, before: parse(c.before), after: parse(c.after) }, who) : needs === 'full')) {
      const no = refusal(403, 'undo_needs_full', { table: c.table_name });
      no.extra = { ...no.extra, needs_scope: 'full', token_scope: scope }; // the two fields the guard sends
      throw no;
    }
    if (c.undone_by) throw refusal(409, 'undo_already', { table: c.table_name });
    if (!how) throw refusal(409, 'undo_unknown_table', { table: c.table_name });
    const before = parse(c.before), after = parse(c.after);
    if (!same(how.read(db, c.row_id, after), after)) throw refusal(409, 'undo_changed_since', { table: c.table_name });
    how.write(db, c.row_id, before, dataDir);
    const next = record(db, { ...who, table: c.table_name, rowId: c.row_id, before: after, after: before });
    db.prepare('UPDATE changes SET undone_by=? WHERE id=?').run(next, c.id);
    return { changeId: next, table: c.table_name };
  });
}

// ---------- prefs: the first user of the mechanism ----------
// One log line per patch: the row is the owner's whole set of stored prefs, so one Undo puts all of them back.

export function readPrefs(db: DatabaseSync, userId: string = OWNER_ID): Record<string, string> {
  const rows = db.prepare('SELECT key, value FROM prefs WHERE user_id=?').all(userId) as { key: string; value: string }[];
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

registerUndoable('prefs', {
  topic: 'prefs',
  read: (db, userId) => readPrefs(db, userId),
  write(db, userId, row) {
    db.prepare('DELETE FROM prefs WHERE user_id=?').run(userId);
    const put = db.prepare('INSERT INTO prefs (user_id, key, value) VALUES (?,?,?)');
    for (const [k, v] of Object.entries(row ?? {})) put.run(userId, k, String(v));
  },
});
