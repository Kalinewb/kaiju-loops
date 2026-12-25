// The project routes (docs/ARCHITECTURE.md KL-039, the same schema as KL-035): list the projects, start one, change its
// settings and finish its setup. What may be set, and what is refused, comes from the project kind of
// shared/setup-schema.ts, so a form and these routes always agree. Every change is one line in the undo log, so one
// Undo takes all of it back, and the open screens are told.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Context, Hono } from 'hono';
import { DRAFT_NAME, validateChange } from '../../shared/setup-schema.ts';
import type { Option, SettingsChange } from '../../shared/setup-schema.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { transaction } from '../db.ts';
import type { EngineContext } from '../engine/context.ts';
import { areasAreUntouched, giveAreasIfNone } from '../engine/areas-default.ts';
import { LOOKS_JOBS } from '../engine/looks-job.ts';
import { MOCK_JOBS } from '../engine/mock-job.ts';
import { PROMISES_JOBS } from '../engine/promises-job.ts';
import { dropStaleRead, READ_JOBS } from '../engine/read-job.ts';
import { giveRulesIfNone, rulesAreUntouched, rulesDifferOnlyInPeople } from '../engine/rules-default.ts';
import { readSampleMarker, sampleMachines } from '../engine/sample-projects.ts';
import { START_JOBS, startNote } from '../engine/start-job.ts';
import { addLookAfterLoop, giveTeamIfNone, OF_TEAM, ownersLoop, teamIsUntouched } from '../engine/team.ts';
import type { Env } from '../http/guard.ts';
import { HttpError, jsonObject, optionalBody } from '../http/errors.ts';
import { refusal } from '../http/refusal.ts';
import { words } from '../../shared/words.ts';
import type { KeptProject } from '../../shared/words-projects.ts';

/** The project fields of the settings schema, as stored. */
export interface ProjectValues {
  repo_url: string | null; main_branch: string; release_branch: string | null; name: string;
  machine_id: string | null; stage: string; owner_only_paths: string[];
}
export interface ProjectView {
  id: string; setup_state: 'setting_up' | 'ready'; values: ProjectValues;
  /** The machines this project may run on, only when they are not the shared choices. */
  machines?: Option[];
}
export interface ProjectList { projects: ProjectView[]; choices: { machines: Option[] } }

const FIELDS = ['repo_url', 'main_branch', 'release_branch', 'name', 'machine_id', 'stage', 'owner_only_paths'] as const;
const COLUMNS = [...FIELDS, 'key', 'setup_state'] as const;

interface ProjectRow {
  id: string; key: string; name: string; repo_url: string | null; main_branch: string; release_branch: string | null;
  machine_id: string | null; stage: string; owner_only_paths: string; setup_state: 'setting_up' | 'ready';
}

const SELECT = 'SELECT id, key, name, repo_url, main_branch, release_branch, machine_id, stage, owner_only_paths, setup_state FROM projects';

function view(db: DatabaseSync, p: ProjectRow): ProjectView {
  const own = ownMachines(db, p);
  return {
    id: p.id, setup_state: p.setup_state, ...(own && { machines: own }),
    values: {
      repo_url: p.repo_url, main_branch: p.main_branch, release_branch: p.release_branch, name: p.name,
      machine_id: p.machine_id, stage: p.stage, owner_only_paths: JSON.parse(p.owner_only_paths) as string[],
    },
  };
}

function find(db: DatabaseSync, id: string): ProjectRow {
  const row = db.prepare(`${SELECT} WHERE id=?`).get(id) as ProjectRow | undefined;
  if (!row) throw refusal(404, 'refusal_project_gone');
  return row;
}

// A sample machine does only made-up work, so a real project is never offered one.

const everyMachine = (db: DatabaseSync): (Option & { value: string })[] =>
  (db.prepare('SELECT id, name FROM machines ORDER BY name, id').all() as { id: string; name: string }[]).map((m) => ({ value: m.id, label: m.name }));

/** The choices every real project shares: the machines that are not sample ones. */
function realMachines(db: DatabaseSync) {
  const sample = sampleMachines(db);
  return everyMachine(db).filter((m) => !sample(m.value));
}

/**
 * The project's own choices, when they differ from the shared ones: every machine for a sample project, and for a real
 * one that is on a sample machine now, that one too, so the screen shows the truth until it is moved.
 */
function ownMachines(db: DatabaseSync, p: Pick<ProjectRow, 'id' | 'machine_id'>): ReturnType<typeof everyMachine> | undefined {
  if (readSampleMarker(db)?.projects.includes(p.id)) return everyMachine(db);
  const sample = sampleMachines(db);
  if (!p.machine_id || !sample(p.machine_id)) return undefined;
  return everyMachine(db).filter((m) => m.value === p.machine_id || !sample(m.value));
}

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

// ---------- what work under way is tied to ----------

/** A started task, a running test run and a running deploy are tied to the machine and the code they were given. */
const TIED = ['machine_id', 'repo_url', 'main_branch'] as const;

/**
 * Refuses a new machine, address or main line while a task of the project has an open attempt (one that waits for the
 * owner's OK is open too), or while its tests or a deploy run: their result would be applied to the new code. Such a job
 * is leased as soon as it is made and ends when its lease is lost. A value that is already stored is no change. Call in
 * the transaction that writes.
 */
function refuseMoveUnderWork(db: DatabaseSync, id: string, next: Record<string, unknown>): void {
  const stored = find(db, id);
  if (!TIED.some((k) => k in next && next[k] !== stored[k])) return;
  if (db.prepare('SELECT 1 FROM attempts a JOIN tasks t ON t.id=a.task_id WHERE t.project_id=? AND a.ended_at IS NULL').get(id)) {
    throw refusal(409, 'project_move_busy');
  }
  if (db.prepare("SELECT 1 FROM jobs WHERE project_id=? AND kind IN ('batch','bisect','deploy') AND state='leased'").get(id)) {
    throw refusal(409, 'project_move_testing');
  }
}

// ---------- Undo ----------
// The row holds the project's stored settings, its key and whether its loop exists, so undoing one change never takes
// back a newer, unrelated one.

function readProject(db: DatabaseSync, id: string): Row | null {
  const p = db.prepare(`${SELECT} WHERE id=?`).get(id) as ProjectRow | undefined;
  if (!p) return null;
  const loop = db.prepare('SELECT state FROM loops WHERE id=?').get(id) as { state: string } | undefined;
  const { id: _id, ...stored } = p;
  return { ...stored, owner_only_paths: JSON.parse(p.owner_only_paths), loop: loop?.state ?? null };
}

/** What setting a project up asks a computer: the rounds of the start talk, the readings of its code, its example screens, its mock and its promises. */
const SETUP_JOBS = `((${START_JOBS}) OR (${READ_JOBS}) OR (${LOOKS_JOBS}) OR (${MOCK_JOBS}) OR (${PROMISES_JOBS}))`;

/**
 * Takes away the start talk, the readings, the example screens, the mocks and the promises of a draft project: the jobs go, and their model runs stay with no project and
 * no job, so the money spent still counts. One running on a machine is work, so it keeps the project. Call in a transaction.
 */
function removeStartTalk(db: DatabaseSync, id: string): void {
  if (db.prepare(`SELECT 1 FROM jobs WHERE project_id=? AND ${SETUP_JOBS} AND state='leased'`).get(id)) throw refusal(409, 'project_has_work', { kept: 'setup' });
  db.prepare(`UPDATE model_runs SET job_id=NULL, project_id=NULL WHERE job_id IN (SELECT id FROM jobs WHERE project_id=? AND ${SETUP_JOBS})`).run(id);
  db.prepare(`DELETE FROM jobs WHERE project_id=? AND ${SETUP_JOBS}`).run(id);
}

// ---------- what setting a project up gives it ----------

/**
 * What finishing the setup gives: the team of the loop's preset when the project has none, the usual areas and rules when
 * it has none of those, and, with the first finish of a new team, the "Look after" loop. It comes after the team and its
 * rules, which name the Build team's people.
 */
function giveSetup(db: DatabaseSync, id: string, firstFinish: boolean): void {
  const newTeam = giveTeamIfNone(db, id);
  giveAreasIfNone(db, id);
  giveRulesIfNone(db, id);
  // Only with the first finish, so a "Look after" loop the owner removed stays gone.
  if (newTeam && firstFinish) addLookAfterLoop(db, id);
}

/** The undo log's table for what goes with a removed project. Nothing registers it, so it is never undone by itself. */
const KEPT = 'project_start';
type Stored = Record<string, SQLInputValue>;
/** `jobs` is missing from a copy written before the setup's jobs were kept. `runs` are the ids of a job's model runs. */
interface Kept { areas: Stored[]; loop: Stored | null; jobs?: { row: Stored; runs: string[] }[] }

/**
 * Keeps the areas, the Build loop and the setup's jobs of a project that is about to be removed, each row whole, and
 * which model runs were each job's. Call before removeStartTalk takes the jobs away.
 */
function keepStart(db: DatabaseSync, id: string): void {
  const runs = db.prepare('SELECT id FROM model_runs WHERE job_id=? ORDER BY rowid');
  const jobs = db.prepare(`SELECT * FROM jobs WHERE project_id=? AND ${SETUP_JOBS} ORDER BY rowid`).all(id) as Stored[];
  const kept: Kept = {
    jobs: jobs.map((row) => ({ row, runs: (runs.all(row.id!) as { id: string }[]).map((r) => r.id) })),
    areas: db.prepare('SELECT * FROM sensitive_areas WHERE project_id=? ORDER BY sort, rowid').all(id) as Stored[],
    loop: (db.prepare('SELECT * FROM loops WHERE id=?').get(id) ?? null) as Stored | null,
  };
  record(db, { actor: 'system', via: 'engine', table: KEPT, rowId: id, before: { ...kept }, after: null });
}

function insertRow(db: DatabaseSync, table: 'sensitive_areas' | 'loops' | 'jobs', row: Stored): void {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(',')})`).run(...Object.values(row));
}

/** Puts back what was kept when the project was last removed. False when nothing was: it was removed before that was done. */
function putStartBack(db: DatabaseSync, id: string): boolean {
  const line = db.prepare('SELECT before FROM changes WHERE table_name=? AND row_id=? ORDER BY rowid DESC LIMIT 1')
    .get(KEPT, id) as { before: string } | undefined;
  if (!line) return false;
  const { areas, loop, jobs = [] } = JSON.parse(line.before) as Kept;
  // In the order they were made in: the newest job of a kind is found by created_at and then rowid.
  const giveBack = db.prepare('UPDATE model_runs SET job_id=?, project_id=? WHERE id=? AND job_id IS NULL AND project_id IS NULL');
  for (const { row, runs } of jobs) {
    insertRow(db, 'jobs', row);
    for (const run of runs) giveBack.run(row.id!, id, run);
  }
  for (const area of areas) insertRow(db, 'sensitive_areas', area);
  if (loop) {
    // A team that was removed since then cannot be named any more.
    const gone = !db.prepare('SELECT 1 FROM presets WHERE id=?').get(loop.preset_id ?? null);
    insertRow(db, 'loops', gone ? { ...loop, preset_id: null } : loop);
  }
  return true;
}

/**
 * The tables whose rows keep a new project, in the order they are looked at, each with what the refusal names. Goals, ideas
 * and tasks have no name of their own: the usual sentence says them.
 */
const KEEPS: readonly (readonly [string, KeptProject?])[] = [
  ['tasks'], ['goals'], ['ideas'], ['sensitive_areas', 'areas'], ['assign_rules', 'rules'], ['lessons', 'lessons'], ['plan_items', 'plan'],
];

function writeProject(db: DatabaseSync, id: string, row: Row | null): void {
  if (row === null) {
    // Removing it would lose what was planned or done for it.
    // The team its preset gave, with nothing changed, is not work: finishing the setup makes it again.
    const has = (t: string) => !!db.prepare(`SELECT 1 FROM ${t} WHERE project_id=?`).get(id);
    const used = KEEPS.find(([t]) => has(t) && !(t === 'sensitive_areas' && areasAreUntouched(db, id)) && !(t === 'assign_rules' && rulesAreUntouched(db, id)));
    if (used) {
      // Rules that no longer fit only because a person was changed are not rules the owner changed.
      const people = used[1] === 'rules' && !teamIsUntouched(db, id) && rulesDifferOnlyInPeople(db, id);
      throw refusal(409, 'project_has_work', { kept: people ? 'people' : used[1] });
    }
    // Asked before the people: somebody in an added loop is that loop's, not a goal, idea or task.
    const theirs = ownersLoop(db, id);
    if (theirs !== null) throw refusal(409, 'project_has_loop', { name: theirs });
    if (has('people') && !teamIsUntouched(db, id)) throw refusal(409, 'project_has_work', { kept: 'people' });
    // A later refusal rolls these two back with the rest of the Undo.
    keepStart(db, id);
    removeStartTalk(db, id);
    try {
      // By project_id on purpose: removing a project removes every loop it has, not only its Build loop. None is the owner's.
      db.prepare('DELETE FROM loops WHERE project_id=?').run(id);
      db.prepare('DELETE FROM projects WHERE id=?').run(id);
    } catch { throw refusal(409, 'project_has_work', { kept: 'work' }); }
    return;
  }
  const values = COLUMNS.map((c) => (c === 'owner_only_paths' ? JSON.stringify(row[c]) : row[c]) as SQLInputValue);
  /** The row is written back as it was, key included: another key would not match the undo log at the next Undo. */
  const refuseTakenKey = () => {
    if (db.prepare('SELECT 1 FROM projects WHERE key=? AND id<>?').get(String(row.key), id)) throw refusal(409, 'project_key_taken');
  };
  const stored = db.prepare('SELECT setup_state FROM projects WHERE id=?').get(id) as Pick<ProjectRow, 'setup_state'> | undefined;
  if (stored) {
    refuseMoveUnderWork(db, id, row);
    refuseTakenKey();
    db.prepare(`UPDATE projects SET ${COLUMNS.map((c) => `${c}=?`).join(', ')} WHERE id=?`).run(...values, id);
    dropStaleRead(db, id);
    // A finish taken back and then taken back again, after the project was removed in between, finds nobody there.
    if (stored.setup_state === 'setting_up' && row.setup_state === 'ready' && !db.prepare(`SELECT 1 FROM people WHERE ${OF_TEAM}`).get(id)) {
      giveSetup(db, id, true);
    }
  } else {
    refuseTakenKey();
    db.prepare(`INSERT INTO projects (id, ${COLUMNS.join(', ')}, created_at) VALUES (?,${COLUMNS.map(() => '?').join(',')},?)`).run(id, ...values, Date.now());
    if (!putStartBack(db, id) && row.loop !== null) db.prepare('INSERT INTO loops (project_id, state) VALUES (?,?)').run(id, String(row.loop));
  }
}
registerUndoable('projects', { topic: 'loops', read: readProject, write: writeProject });

// ---------- the routes ----------

/**
 * Checks a change with the schema; a refusal answers with the code and wordings of its first problem. `project` is the
 * one that changes, null for a new one, which is a real project.
 */
function checked(db: DatabaseSync, body: unknown, project: ProjectRow | null): SettingsChange {
  const choices = (project && ownMachines(db, project)) ?? realMachines(db);
  const asked = (body as { machine_id?: unknown } | null)?.machine_id;
  // A sample machine that is there but not offered gets its own reason; an unknown id is left to the schema.
  if (typeof asked === 'string' && sampleMachines(db)(asked) && !choices.some((m) => m.value === asked)
    && everyMachine(db).some((m) => m.value === asked)) throw refusal(400, 'project_sample_machine');
  const result = validateChange('project', body, { choices: { machines: choices } });
  if (!result.ok) {
    const first = Object.values(result.errors)[0]; // the schema's own code and wordings, passed on as they are
    throw new HttpError(400, first.plain, { code: first.code, tech: first.tech });
  }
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
  function change(c: Context<Env>, work: () => { id: string; changeId: string | null; note?: ReturnType<typeof words> }, status: 200 | 201 = 200) {
    const done = transaction(db, work);
    if (done.changeId) {
      ctx.publish({ topic: 'loops' });
      c.header('X-Change-Id', done.changeId);
    }
    return c.json({ ...view(db, find(db, done.id)), ...(done.note && { note: done.note }) }, status);
  }

  /** Writes the one undo line of a change to a project that exists. */
  const log = (c: Context<Env>, id: string, before: Row | null) =>
    record(db, { ...by(c), table: 'projects', rowId: id, before, after: readProject(db, id) });

  app.get('/api/projects', (c) => {
    const rows = db.prepare(`${SELECT} ORDER BY created_at DESC, rowid DESC`).all() as unknown as ProjectRow[];
    return c.json({ projects: rows.map((p) => view(db, p)), choices: { machines: realMachines(db) } } satisfies ProjectList);
  });

  app.post('/api/projects', async (c) => {
    const given = checked(db, await optionalBody(c), null);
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
    const project = find(db, id);
    const given = checked(db, await jsonObject(c), project);
    return change(c, () => {
      const before = readProject(db, id)!;
      refuseMoveUnderWork(db, id, given);
      apply(db, id, given);
      dropStaleRead(db, id);
      const after = readProject(db, id)!;
      // Sending what is already stored changes nothing, so it leaves no line to undo.
      return { id, changeId: JSON.stringify(before) === JSON.stringify(after) ? null : log(c, id, before) };
    });
  });

  app.post('/api/projects/:id/finish', (c) => {
    const id = c.req.param('id');
    return change(c, () => {
      const p = find(db, id);
      if (!p.repo_url?.trim()) throw refusal(400, 'project_needs_repo');
      if (!p.name.trim() || p.name === DRAFT_NAME) throw refusal(400, 'project_needs_name');
      const before = readProject(db, id)!;
      db.prepare("UPDATE projects SET setup_state='ready' WHERE id=?").run(id);
      // The key is the prefix of every task id, so it only follows the name while there are no tasks.
      if (!db.prepare('SELECT 1 FROM tasks WHERE project_id=?').get(id)) {
        db.prepare('UPDATE projects SET key=? WHERE id=?').run(uniqueKey(db, p.name, id), id);
      }
      // Undo of a finish leaves what was given, so finishing again adds nothing.
      giveSetup(db, id, p.setup_state !== 'ready');
      const after = readProject(db, id)!;
      return { id, changeId: JSON.stringify(before) === JSON.stringify(after) ? null : log(c, id, before), note: startNote(db, id) };
    });
  });
}

