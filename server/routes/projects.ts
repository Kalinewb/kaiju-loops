// The project routes (docs/ARCHITECTURE.md KL-039, the same schema as KL-035): list the projects, start one, change its
// settings and finish its setup. What may be set, and what is refused, comes from the project kind of
// shared/setup-schema.ts, so a form and these routes always agree. Every change is one line in the undo log, so one
// Undo takes all of it back, and the open screens are told.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Context, Hono } from 'hono';
import { validateChange } from '../../shared/setup-schema.ts';
import type { Option, SettingsChange } from '../../shared/setup-schema.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { transaction } from '../db.ts';
import type { EngineContext } from '../engine/context.ts';
import type { Env } from '../http/guard.ts';
import { HttpError, jsonObject } from '../http/errors.ts';

/** The project fields of the settings schema, as stored. */
export interface ProjectValues {
  repo_url: string | null; main_branch: string; release_branch: string | null; name: string;
  machine_id: string | null; stage: string; owner_only_paths: string[];
}
export interface ProjectView { id: string; setup_state: 'setting_up' | 'ready'; values: ProjectValues }
export interface ProjectList { projects: ProjectView[]; choices: { machines: Option[] } }

/** What a project without a name is called until the owner names it. */
export const DRAFT_NAME = 'New project';

const NO_PROJECT = 'This project is not in VibMngr any more. Choose another one. Nothing was changed.';
const NEEDS_REPO = 'Say where the code is before you finish: add the web address of the repository, or the folder on the machine. Nothing was changed.';
const NEEDS_NAME = 'Give the project a name before you finish. Nothing was changed.';
const HAS_WORK = 'This project already has goals, ideas or tasks, so it was kept. Nothing was changed.';

const FIELDS = ['repo_url', 'main_branch', 'release_branch', 'name', 'machine_id', 'stage', 'owner_only_paths'] as const;
const COLUMNS = [...FIELDS, 'key', 'setup_state'] as const;

interface ProjectRow {
  id: string; key: string; name: string; repo_url: string | null; main_branch: string; release_branch: string | null;
  machine_id: string | null; stage: string; owner_only_paths: string; setup_state: 'setting_up' | 'ready';
}

const SELECT = 'SELECT id, key, name, repo_url, main_branch, release_branch, machine_id, stage, owner_only_paths, setup_state FROM projects';

function view(p: ProjectRow): ProjectView {
  return {
    id: p.id, setup_state: p.setup_state,
    values: {
      repo_url: p.repo_url, main_branch: p.main_branch, release_branch: p.release_branch, name: p.name,
      machine_id: p.machine_id, stage: p.stage, owner_only_paths: JSON.parse(p.owner_only_paths) as string[],
    },
  };
}

function find(db: DatabaseSync, id: string): ProjectRow {
  const row = db.prepare(`${SELECT} WHERE id=?`).get(id) as ProjectRow | undefined;
  if (!row) throw new HttpError(404, NO_PROJECT);
  return row;
}

const machines = (db: DatabaseSync): Option[] =>
  (db.prepare('SELECT id, name FROM machines ORDER BY name, id').all() as { id: string; name: string }[]).map((m) => ({ value: m.id, label: m.name }));

// ---------- the task key ----------

/** The first letters of the words of a name, in capitals ("Kaiju Planner Board" is KPB). "P" when there is none. */
export function keyPrefix(name: string): string {
  const letters = name.split(/\s+/).map((w) => /[A-Za-z0-9]/.exec(w)?.[0] ?? '').join('').toUpperCase().slice(0, 5);
  return letters || 'P';
}

/** The prefix, made unique by adding digits (K, K2, K3 ...). `except` is the project that already holds its own key. */
function uniqueKey(db: DatabaseSync, name: string, except: string | null): string {
  const base = keyPrefix(name);
  const taken = db.prepare('SELECT 1 FROM projects WHERE key=? AND id<>?');
  for (let n = 1; ; n++) {
    const key = n === 1 ? base : `${base}${n}`;
    if (!taken.get(key, except ?? '')) return key;
  }
}

// ---------- Undo ----------
// The row holds the project's stored settings, its key and whether its loop exists, so undoing one change never takes
// back a newer, unrelated one.

function readProject(db: DatabaseSync, id: string): Row | null {
  const p = db.prepare(`${SELECT} WHERE id=?`).get(id) as ProjectRow | undefined;
  if (!p) return null;
  const loop = db.prepare('SELECT state FROM loops WHERE project_id=?').get(id) as { state: string } | undefined;
  const { id: _id, ...stored } = p;
  return { ...stored, owner_only_paths: JSON.parse(p.owner_only_paths), loop: loop?.state ?? null };
}

function writeProject(db: DatabaseSync, id: string, row: Row | null): void {
  if (row === null) {
    // Removing it would lose what was planned or done for it.
    const used = ['tasks', 'goals', 'ideas', 'people', 'sensitive_areas'].some((t) => db.prepare(`SELECT 1 FROM ${t} WHERE project_id=?`).get(id));
    if (used) throw new HttpError(409, HAS_WORK);
    try {
      db.prepare('DELETE FROM loops WHERE project_id=?').run(id);
      db.prepare('DELETE FROM projects WHERE id=?').run(id);
    } catch { throw new HttpError(409, HAS_WORK); }
    return;
  }
  const values = COLUMNS.map((c) => (c === 'owner_only_paths' ? JSON.stringify(row[c]) : row[c]) as SQLInputValue);
  if (db.prepare('SELECT 1 FROM projects WHERE id=?').get(id)) {
    db.prepare(`UPDATE projects SET ${COLUMNS.map((c) => `${c}=?`).join(', ')} WHERE id=?`).run(...values, id);
  } else {
    db.prepare(`INSERT INTO projects (id, ${COLUMNS.join(', ')}, created_at) VALUES (?,${COLUMNS.map(() => '?').join(',')},?)`).run(id, ...values, Date.now());
    if (row.loop !== null) db.prepare('INSERT INTO loops (project_id, state) VALUES (?,?)').run(id, String(row.loop));
  }
}
registerUndoable('projects', { topic: 'loops', read: readProject, write: writeProject });

// ---------- the routes ----------

/** A body that may be left out, which means no changes. */
async function optionalBody(c: Context<Env>): Promise<Record<string, unknown>> {
  return (await c.req.text()) === '' ? {} : jsonObject(c);
}

/** Checks a change with the schema; a refusal answers with the plain text of its first problem. */
function checked(db: DatabaseSync, body: unknown): SettingsChange {
  const result = validateChange('project', body, { choices: { machines: machines(db) } });
  if (!result.ok) throw new HttpError(400, Object.values(result.errors)[0].plain);
  return result.change;
}

function apply(db: DatabaseSync, id: string, change: SettingsChange): void {
  const keys = Object.keys(change);
  if (!keys.length) return;
  const stored = (k: string): SQLInputValue => (k === 'owner_only_paths' ? JSON.stringify(change[k]) : change[k]) as SQLInputValue;
  db.prepare(`UPDATE projects SET ${keys.map((k) => `${k}=?`).join(', ')} WHERE id=?`).run(...keys.map(stored), id);
}

export function projectRoutes(app: Hono<Env>, ctx: Pick<EngineContext, 'db' | 'publish' | 'now'>): void {
  const { db } = ctx;
  const by = (c: Context<Env>) => ({ actor: c.get('actor'), via: c.get('via') });

  /** Makes one change in a transaction, tells the screens once it is in, and names its undo line. */
  function change(c: Context<Env>, work: () => { id: string; changeId: string | null }, status: 200 | 201 = 200) {
    const done = transaction(db, work);
    if (done.changeId) {
      ctx.publish({ topic: 'loops' });
      c.header('X-Change-Id', done.changeId);
    }
    return c.json(view(find(db, done.id)), status);
  }

  /** Writes the one undo line of a change to a project that exists. */
  const log = (c: Context<Env>, id: string, before: Row | null) =>
    record(db, { ...by(c), table: 'projects', rowId: id, before, after: readProject(db, id) });

  app.get('/api/projects', (c) => {
    const rows = db.prepare(`${SELECT} ORDER BY created_at DESC, rowid DESC`).all() as unknown as ProjectRow[];
    return c.json({ projects: rows.map(view), choices: { machines: machines(db) } } satisfies ProjectList);
  });

  app.post('/api/projects', async (c) => {
    const given = checked(db, await optionalBody(c));
    const id = randomUUID();
    return change(c, () => {
      const name = typeof given.name === 'string' && given.name ? given.name : DRAFT_NAME;
      db.prepare('INSERT INTO projects (id, key, name, created_at) VALUES (?,?,?,?)')
        .run(id, uniqueKey(db, name === DRAFT_NAME ? '' : name, null), name, ctx.now());
      db.prepare("INSERT INTO loops (project_id, state) VALUES (?, 'setting_up')").run(id);
      apply(db, id, given);
      return { id, changeId: log(c, id, null) };
    }, 201);
  });

  app.patch('/api/projects/:id', async (c) => {
    const id = c.req.param('id');
    find(db, id);
    const given = checked(db, await jsonObject(c));
    return change(c, () => {
      const before = readProject(db, id)!;
      apply(db, id, given);
      const after = readProject(db, id)!;
      // Sending what is already stored changes nothing, so it leaves no line to undo.
      return { id, changeId: JSON.stringify(before) === JSON.stringify(after) ? null : log(c, id, before) };
    });
  });

  app.post('/api/projects/:id/finish', (c) => {
    const id = c.req.param('id');
    return change(c, () => {
      const p = find(db, id);
      if (!p.repo_url?.trim()) throw new HttpError(400, NEEDS_REPO);
      if (!p.name.trim() || p.name === DRAFT_NAME) throw new HttpError(400, NEEDS_NAME);
      const before = readProject(db, id)!;
      db.prepare("UPDATE projects SET setup_state='ready' WHERE id=?").run(id);
      // The key is the prefix of every task id, so it only follows the name while there are no tasks.
      if (!db.prepare('SELECT 1 FROM tasks WHERE project_id=?').get(id)) {
        db.prepare('UPDATE projects SET key=? WHERE id=?').run(uniqueKey(db, p.name, id), id);
      }
      const after = readProject(db, id)!;
      return { id, changeId: JSON.stringify(before) === JSON.stringify(after) ? null : log(c, id, before) };
    });
  });
}

