// Sample data (asked for by the owner): three made-up projects, so that an empty install can show every screen working,
// and one step that takes all of it away again. The `sample_data` row of `settings` says what is sample. Removal reads
// the database's own foreign keys and names no table of work, so whatever is later added to the samples goes too. The
// same reading takes one task of a sample project away (removeSampleTask), for the live project that goes on and on.
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite';
import { words } from '../../shared/words.ts';
import { transaction } from '../db.ts';
import { seedPresets } from '../presets-seed.ts';
import { giveAreasIfNone } from './areas-default.ts';
import { giveRulesIfNone } from './rules-default.ts';
import { giveTeamIfNone } from './team.ts';

/** What is sample data. `live` is the project that a sample machine may really work on. */
export interface SampleMarker { projects: string[]; machines: string[]; providers: string[]; live: string }

const MARKER = 'sample_data';
const MACHINE = 'sample-machine';
const DAY_MS = 86_400_000;

const SAMPLES = [
  { id: 'sample-northwind-shop', key: 'NS', name: 'Northwind Shop', stage: 'development', preset: 'product-team', state: 'running',
    goals: ['Let people buy without making an account', 'Make product pages open faster on a phone'] },
  { id: 'sample-ledger-api', key: 'LA', name: 'Ledger API', stage: 'maintained', preset: 'maintenance-team', state: 'stopped',
    goals: ['Keep every payment record correct and complete', 'Say clearly why a payment was turned down'] },
  { id: 'sample-pocket-notes', key: 'PN', name: 'Pocket Notes', stage: 'prototype', preset: 'prototype-crew', state: 'running',
    goals: ['Write a note and find it again later', 'Keep working without a connection'] },
] as const;
const LIVE = 'sample-pocket-notes';

/** How the two sample projects that stand still are tested. The live one has none: its scratch repository is really worked on. */
const CHECKS = JSON.stringify({ static: [{ cmd: 'npm run lint', expect: 'exit0' }], full: [{ cmd: 'npm test', expect: 'exit0' }] });

export function readSampleMarker(db: DatabaseSync): SampleMarker | null {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(MARKER) as { value: string } | undefined;
  return row ? JSON.parse(row.value) as SampleMarker : null;
}

export const sampleIsPresent = (db: DatabaseSync): boolean => readSampleMarker(db) !== null;

/**
 * Which ids are a sample machine's: the ones the marker lists (the live sample's joins like any machine and is known only
 * from there), and any that starts with 'sample-'. Such a machine does no real work.
 */
export function sampleMachines(db: DatabaseSync): (id: string) => boolean {
  const marked = new Set(readSampleMarker(db)?.machines);
  return (id) => id.startsWith('sample-') || marked.has(id);
}

/**
 * Does the project stand still: a sample project on a sample machine that is not the live one (`liveMachine`, which
 * sample-live.ts adds to the marker), so that no computer ever works on it. One the owner moved to a real machine does not.
 */
export function standsStill(db: DatabaseSync, projectId: string): boolean {
  const marker: (SampleMarker & { liveMachine?: string }) | null = readSampleMarker(db);
  if (!marker?.projects.includes(projectId)) return false;
  const machine = (db.prepare('SELECT machine_id FROM projects WHERE id=?').get(projectId) as { machine_id: string | null } | undefined)?.machine_id;
  return !!machine && machine !== marker.liveMachine && marker.machines.includes(machine);
}

/** The key itself, or with a digit added when a project of the owner already has it. */
function freeKey(db: DatabaseSync, base: string): string {
  const taken = db.prepare('SELECT 1 FROM projects WHERE key=?');
  let key = base;
  for (let n = 2; taken.get(key); n++) key = `${base}${n}`;
  return key;
}

/** Adds the sample machine and projects, all or nothing. `added` is false when they are already there. */
export function addSampleProjects(db: DatabaseSync, now: number): { added: boolean; marker: SampleMarker } {
  return transaction(db, () => {
    const present = readSampleMarker(db);
    if (present) return { added: false, marker: present };
    seedPresets(db); // a loop names its preset, so the row must be there
    db.prepare("INSERT INTO machines (id, name, engineer_slots, state, last_seen_at) VALUES (?, 'Sample machine', 3, 'ready', ?)").run(MACHINE, now);
    let { rank } = db.prepare('SELECT coalesce(max(rank), 0) AS rank FROM goals').get() as { rank: number };
    SAMPLES.forEach((s, i) => {
      // One millisecond apart, so that the newest-first project list keeps the order above.
      db.prepare(`INSERT INTO projects (id, key, name, repo_url, main_branch, machine_id, stage, setup_state, created_at)
          VALUES (?,?,?,?,'main',?,?,'ready',?)`)
        .run(s.id, freeKey(db, s.key), s.name, `https://example.com/${s.id}.git`, MACHINE, s.stage, now - i);
      if (s.id !== LIVE) db.prepare('UPDATE projects SET check_config=? WHERE id=?').run(CHECKS, s.id);
      // Started a day ago, so a running sample loop is past its gradual start.
      db.prepare('INSERT INTO loops (project_id, state, preset_id, started_at) VALUES (?,?,?,?)')
        .run(s.id, s.state, s.preset, s.state === 'running' ? now - DAY_MS : null);
      if (s.state === 'stopped') {
        const w = words('loop_stopped_ready');
        db.prepare("UPDATE loops SET state_reason_code=?, state_reason_tech=?, state_reason_plain=?, state_reason_plain_by='template' WHERE id=?")
          .run(w.code, w.tech, w.plain, s.id);
      }
      giveTeamIfNone(db, s.id);
      giveAreasIfNone(db, s.id);
      giveRulesIfNone(db, s.id);
      s.goals.forEach((title, n) => db.prepare('INSERT INTO goals (id, project_id, rank, title, created_at) VALUES (?,?,?,?,?)')
        .run(`${s.id}-goal-${n + 1}`, s.id, ++rank, title, now));
    });
    const marker: SampleMarker = { projects: SAMPLES.map((s) => s.id), machines: [MACHINE], providers: [], live: LIVE };
    db.prepare('INSERT INTO settings (key, value) VALUES (?,?)').run(MARKER, JSON.stringify(marker));
    return { added: true, marker };
  });
}

// ---------- removal ----------

/** What the marker lists. A row of these tables is sample only when its own id is listed, whatever it refers to. */
const ROOTS = ['projects', 'machines', 'providers'];

/** One foreign key: `table.from` refers to `parent.to`. */
interface Link { table: string; from: string; parent: string; to: string; nullable: boolean }
type Found = Record<string, SQLOutputValue>;

/** Every foreign key, and for each table the columns that identify one of its rows. */
function schema(db: DatabaseSync): { links: Link[]; keys: Map<string, string[]> } {
  const links: Link[] = [];
  const keys = new Map<string, string[]>();
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
  for (const { name } of tables) {
    const columns = db.prepare('SELECT name, "notnull" AS required, pk FROM pragma_table_info(?)').all(name) as { name: string; required: number; pk: number }[];
    const primary = columns.filter((c) => c.pk).sort((a, b) => a.pk - b.pk).map((c) => c.name);
    keys.set(name, primary.length ? primary : ['rowid']);
    const found = db.prepare('SELECT seq, "table" AS parent, "from", "to" FROM pragma_foreign_key_list(?)').all(name) as { seq: number; parent: string; from: string; to: string | null }[];
    for (const f of found) {
      // Following one column of a longer key would take too much with it.
      if (f.seq > 0) throw new Error(`removeSampleData cannot follow the many-column foreign key of ${name}`);
      links.push({ table: name, from: f.from, parent: f.parent, to: f.to ?? 'id', nullable: !columns.find((c) => c.name === f.from)!.required });
    }
  }
  return { links, keys };
}

/**
 * A choice of rows, by table. `add` picks one row. `follow` then picks, table by table, every row that refers to a picked
 * one through a foreign key and that `goes` says goes with it.
 */
function picking(db: DatabaseSync, links: Link[], keys: Map<string, string[]>) {
  const picked = new Map<string, Map<string, Found>>();
  const keyOf = (table: string, row: Found) => JSON.stringify(keys.get(table)!.map((k) => row[k]));
  const values = (table: string, column: string) => new Set([...picked.get(table)?.values() ?? []].map((r) => r[column]));
  const referring = (table: string, column: string, to: Set<SQLOutputValue>): Found[] => {
    const rowid = keys.get(table)![0] === 'rowid' ? 'rowid AS rowid, ' : '';
    return db.prepare(`SELECT ${rowid}* FROM "${table}" WHERE "${column}" IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...to]));
  };
  const add = (table: string, row: Found): boolean => {
    const rows = picked.get(table) ?? new Map<string, Found>();
    picked.set(table, rows);
    const key = keyOf(table, row);
    if (rows.has(key)) return false;
    rows.set(key, row);
    return true;
  };
  const follow = (goes: (l: Link, row: Found) => boolean): void => {
    for (let grew = true; grew;) {
      grew = false;
      for (const l of links) {
        for (const row of referring(l.table, l.from, values(l.parent, l.to))) if (goes(l, row) && add(l.table, row)) grew = true;
      }
    }
  };
  return { picked, keyOf, values, referring, add, follow };
}
type Picking = ReturnType<typeof picking>;

/**
 * The rows that belong to what the marker lists. A row with a project belongs to that project. Without one it goes where
 * its task, attempt, job or batch goes. With none of those it goes with its machine or provider.
 */
function sampleRows(db: DatabaseSync, marker: SampleMarker, links: Link[], keys: Map<string, string[]>): Picking {
  const rows = picking(db, links, keys);

  /** The tables whose rows are part of a project's work: those that refer to a project, directly or through another. */
  const work = new Set(['projects']);
  for (let size = 0; size !== work.size;) {
    size = work.size;
    for (const l of links) if (work.has(l.parent) && !ROOTS.includes(l.table)) work.add(l.table);
  }

  const belongs = (table: string, row: Found): boolean => {
    const set = links.filter((l) => l.table === table && row[l.from] !== null);
    const byProject = set.filter((l) => l.parent === 'projects');
    const byWork = byProject.length ? byProject : set.filter((l) => work.has(l.parent));
    return (byWork.length ? byWork : set.filter((l) => ROOTS.includes(l.parent))).some((l) => rows.values(l.parent, l.to).has(row[l.from]));
  };

  for (const root of ROOTS) for (const row of rows.referring(root, 'id', new Set(marker[root as 'projects' | 'machines' | 'providers']))) rows.add(root, row);
  rows.follow((l, row) => !ROOTS.includes(l.table) && belongs(l.table, row));
  return rows;
}

/**
 * Deletes the picked rows. A row that stays and points at one of them loses that pointer. Returns the ids of what went.
 * Call inside a transaction.
 */
function deleteRows(db: DatabaseSync, links: Link[], keys: Map<string, string[]>, { picked, keyOf, values, referring }: Picking): Set<string> {
  const where = (table: string) => keys.get(table)!.map((k) => `"${k}"=?`).join(' AND ');
  const identity = (table: string, row: Found) => keys.get(table)!.map((k) => row[k] as SQLInputValue);

  // Foreign keys are judged when the transaction ends, so rows may go in any order. A break then undoes everything.
  db.exec('PRAGMA defer_foreign_keys = ON');
  for (const l of links) {
    if (!l.nullable) continue;
    for (const row of referring(l.table, l.from, values(l.parent, l.to))) {
      if (!picked.get(l.table)?.has(keyOf(l.table, row))) db.prepare(`UPDATE "${l.table}" SET "${l.from}"=NULL WHERE ${where(l.table)}`).run(...identity(l.table, row));
    }
  }
  const gone = new Set<string>();
  for (const [table, rows] of picked) {
    for (const row of rows.values()) {
      if (typeof row.id === 'string') gone.add(row.id);
      db.prepare(`DELETE FROM "${table}" WHERE ${where(table)}`).run(...identity(table, row));
    }
  }
  return gone;
}

/** A value and every object inside it. */
function* objectsIn(value: unknown): Generator<Record<string, unknown>> {
  if (value === null || typeof value !== 'object') return;
  yield value as Record<string, unknown>;
  for (const inner of Object.values(value)) yield* objectsIn(inner);
}

/**
 * Deletes every line of the undo log about sample data. A line is known by the rows it names (`question/task/attempt`,
 * or `goal,goal` for an order: all of them have to be sample) or by the sample project or task written in what it
 * recorded, which is all that is left of a row that was already removed. `gone` holds the ids of the sample rows.
 */
function forgetSampleChanges(db: DatabaseSync, projects: Set<unknown>, gone: Set<unknown>): void {
  const stored = db.prepare('SELECT id, row_id, before, after FROM changes').all() as
    { id: string; row_id: string; before: string | null; after: string | null }[];
  const lines = stored.map((c) => ({
    id: c.id, names: c.row_id.split(/[,/]/), recorded: [c.before, c.after].map((text) => JSON.parse(text ?? 'null') as unknown),
  }));
  // First learn what was removed earlier, so that the lines which only name such a row go too.
  for (const { names, recorded } of lines) {
    for (const row of recorded) {
      for (const o of objectsIn(row)) {
        if (!projects.has(o.project_id)) continue;
        // At the top it is the named row itself. Further in it is another row, such as the task made from an idea.
        // Only a real id is learned: an `undefined` in `gone` would match every line without a task.
        for (const id of o === row ? names : [o.id]) if (typeof id === 'string') gone.add(id);
      }
    }
  }
  const forget = db.prepare('DELETE FROM changes WHERE id=?');
  for (const { id, names, recorded } of lines) {
    const sample = names.every((name) => gone.has(name))
      || [...objectsIn(recorded)].some((o) => projects.has(o.project_id) || gone.has(o.task_id));
    if (sample) forget.run(id);
  }
}

/**
 * Gives the owner back an idea that was shaped into a task of a sample project. An idea names its tasks in a list, not by
 * a foreign key. With none of them left it is new again, whatever the sample team made of it, so that it can be shaped or
 * dropped. The undo lines of that shaping go too: undoing one would make the idea wait for a task that is not there.
 */
function giveIdeasBack(db: DatabaseSync, gone: Set<unknown>): void {
  const ideas = db.prepare("SELECT id, task_ids FROM ideas WHERE task_ids <> '[]'").all() as { id: string; task_ids: string }[];
  for (const { id, task_ids } of ideas) {
    const tasks = JSON.parse(task_ids) as string[];
    const left = tasks.filter((task) => !gone.has(task));
    if (left.length === tasks.length) continue;
    db.prepare('UPDATE ideas SET task_ids=? WHERE id=?').run(JSON.stringify(left), id);
    if (left.length) continue;
    db.prepare("UPDATE ideas SET state='new' WHERE id=?").run(id);
    db.prepare(`DELETE FROM changes WHERE table_name='ideas' AND row_id=?
      AND (before ->> 'state' IN ('shaping','shaped') OR after ->> 'state' IN ('shaping','shaped'))`).run(id);
  }
}

/**
 * A link that only points at a task, such as another task's parent_id or the culprit of a whole-suite run. Such a row is
 * not about the task. What is about it names it as `task_id`, or cannot be without it.
 */
const onlyPoints = (l: Link): boolean => l.parent === 'tasks' && l.from !== 'task_id' && l.nullable;

/**
 * Takes one task of a sample project away, in one transaction: the task, everything recorded about it, the undo lines of
 * those rows and the made-up idea it came from. A row that only points at it stays and loses that pointer. Returns the
 * ids of the removed jobs, whose log folders the caller deletes once this is committed. Returns null, and changes
 * nothing, when there is no such task or its project is not sample data.
 */
export function removeSampleTask(db: DatabaseSync, taskId: string): string[] | null {
  return transaction(db, () => {
    const marker = readSampleMarker(db);
    const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
    if (!marker || !task || !marker.projects.includes(task.project_id as string)) return null;
    const { links, keys } = schema(db);
    const rows = picking(db, links, keys);
    rows.add('tasks', task);
    rows.follow((l) => !onlyPoints(l));
    const jobs = [...rows.values('jobs', 'id')] as string[];
    const gone = deleteRows(db, links, keys, rows);

    // A made-up idea (its id says so) goes with its last task. An idea of the owner is given back instead.
    const ideas = db.prepare(`DELETE FROM ideas WHERE instr(id, 'sample-') = 1
        AND EXISTS (SELECT 1 FROM json_each(task_ids) WHERE value = ?1)
        AND NOT EXISTS (SELECT 1 FROM json_each(task_ids) WHERE value <> ?1) RETURNING id`).all(taskId) as { id: string }[];
    for (const { id } of ideas) gone.add(id);
    giveIdeasBack(db, gone);
    // No project: only the lines about the removed rows go, and those about the rest of the project stay.
    forgetSampleChanges(db, new Set(), gone);
    return jobs;
  });
}

/**
 * Removes all sample data in one transaction. A row of the owner that points at a sample row (a project moved to the
 * sample machine, an idea shaped into a sample task) is kept and only loses that pointer. Returns false when there was
 * no sample data.
 */
export function removeSampleData(db: DatabaseSync): boolean {
  return transaction(db, () => {
    const marker = readSampleMarker(db);
    if (!marker) return false;
    const { links, keys } = schema(db);
    const gone = deleteRows(db, links, keys, sampleRows(db, marker, links, keys));

    // Ideas, the undo log and the settings point at rows without a foreign key. An Undo left behind could bring a sample
    // row back.
    giveIdeasBack(db, gone);
    forgetSampleChanges(db, new Set(marker.projects), gone);
    const unset = db.prepare("DELETE FROM settings WHERE instr(':' || key || ':', ':' || ? || ':') > 0");
    for (const id of [...marker.projects, ...marker.machines, ...marker.providers]) unset.run(id);
    db.prepare('DELETE FROM settings WHERE key=?').run(MARKER);
    return true;
  });
}
