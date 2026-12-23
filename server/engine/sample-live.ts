// The sample project that runs live, so that the board, the tests and the meters move with no AI key. One sample project
// (the marker's `live`) gets a scratch repository under the data folder and a machine of its own, and the server process
// works it with the sample runner (runner/sample-runner.ts), which holds the fake provider only. Every few minutes a
// made-up idea arrives, as one the owner shaped would, and the usage meters rise a little. It goes on for as long as the
// data is there: only so many made-up ideas and usage figures are kept, and the oldest finished one makes room.
//
// addLiveSample writes the setup once; startLiveSample is what the server process runs: it starts and stops the sample
// runner and its timer as the data says, so a restart picks up where it was. It also looks every few seconds whether
// another program (the sample command) filled or removed the data, and after a failed start tries again once a pause has
// passed. stopLiveSample is for removal.
//
// The sample project is the owner's to move: once it is on a machine that is not the sample's own, it is left there, with
// the repository address the owner gave it.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, platform, totalmem } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { RUNNER_VERSION } from '../../runner/index.ts';
import { makeScratchRepo, sampleIdeas, startSampleRunner } from '../../runner/sample-runner.ts';
import type { SampleRunner } from '../../runner/sample-runner.ts';
import type { StreamMessage } from '../../shared/api.ts';
import { words } from '../../shared/words.ts';
import { details, transaction } from '../db.ts';
import { setPhase } from './apply.ts';
import { jobLogFolder } from './log-folder.ts';
import { createJoinCode, registerMachine, spendJoinCode } from './machines.ts';
import { readSampleMarker, removeSampleTask, standsStill } from './sample-projects.ts';
import type { SampleMarker } from './sample-projects.ts';
import { systemEvent } from './system-event.ts';
import { WAITING_PM } from './waiting.ts';

/** How often a made-up idea arrives. */
export const IDEA_EVERY_MS = 3 * 60_000;
/** How often the server looks whether another program filled or removed the sample data. */
const WATCH_EVERY_MS = 5000;
/** How long after a failed start of the live sample before it is tried again. */
export const RETRY_AFTER_MS = 60_000;
/** What a fill or a removal changes on the open screens. */
export const SAMPLE_TOPICS: StreamMessage['topic'][] = ['tasks', 'loops', 'plan', 'questions', 'events', 'machines'];
/** How many made-up ideas are kept at once. It is also how many texts there are (sampleIdeas), which then start again. */
export const IDEA_COUNT = 12;
const IDEA_ID = 'sample-live-idea-';
/** In the data folder: one folder for each live setup, with its scratch repository and the sample runner's own files. */
export const LIVE_FOLDER = 'sample-live';
const MACHINE_NAME = 'Live sample machine';

const HOUR = 3_600_000;
/** The made-up usage: how long each window lasts, what it starts from after a reset and where it is by the next one. */
const WINDOWS = [
  { window: 'five_hour', length: 5 * HOUR, from: 2, to: 90 },
  { window: 'week', length: 7 * 24 * HOUR, from: 2, to: 90 },
] as const;
/** How long a made-up usage figure is kept: a little longer than the longest window. */
const USAGE_KEPT_MS = 8 * 24 * HOUR;

/** The sample marker with what the live setup adds to it. */
type LiveMarker = SampleMarker & { liveMachine?: string; liveFolder?: string };
interface Setup { projectId: string; machineId: string; folder: string }

const readMarker = (db: DatabaseSync): LiveMarker | null => readSampleMarker(db);
/** The marker as it is stored, to tell whether it changed. Null without sample data. */
const markerText = (db: DatabaseSync): string | null =>
  (db.prepare("SELECT value FROM settings WHERE key='sample_data'").get() as { value: string } | undefined)?.value ?? null;
const tokenFile = (folder: string) => join(folder, 'home', 'token');

function report(e: unknown): void {
  console.warn(`The live sample stopped working, so the sample projects may stand still.\n${details(e)}`);
}

/** Deletes the folder of one live setup, and the folder around it once that is empty. */
function deleteFolder(dataDir: string, name: string): void {
  rmSync(join(dataDir, LIVE_FOLDER, name), { recursive: true, force: true });
  try { rmdirSync(join(dataDir, LIVE_FOLDER)); } catch { /* another setup is in it */ }
}

/**
 * The live setup, when all of it is there: the project, its machine and that machine's key. The project need not be on
 * that machine any more.
 */
function liveSetup(db: DatabaseSync, dataDir: string): Setup | null {
  const marker = readMarker(db);
  if (!marker?.liveMachine || !marker.liveFolder) return null;
  const folder = join(dataDir, LIVE_FOLDER, marker.liveFolder);
  const there = db.prepare('SELECT 1 FROM projects p, machines m WHERE p.id=? AND m.id=?').get(marker.live, marker.liveMachine);
  return there && existsSync(tokenFile(folder)) ? { projectId: marker.live, machineId: marker.liveMachine, folder } : null;
}

/** Whether a live setup may take the sample project: it is there, on no machine or on one of the sample's own. */
function mayTake(db: DatabaseSync, marker: SampleMarker): boolean {
  const project = db.prepare('SELECT machine_id FROM projects WHERE id=?').get(marker.live) as { machine_id: string | null } | undefined;
  return project !== undefined && (project.machine_id === null || marker.machines.includes(project.machine_id));
}

/**
 * Makes the sample project live: its repository becomes a scratch one under the data folder, it moves to a machine of its
 * own that joins with a fresh join code, and its loop runs with the Prototype crew. The other sample projects stay where
 * they are. A setup that lost its machine or key is made again. Returns false, and changes nothing, without sample data,
 * when it is live already, or when the owner has moved the project to a machine that is not the sample's, also when another
 * program made it live, or removed the data, while this call was at it.
 */
export function addLiveSample(db: DatabaseSync, dataDir: string, now: number): boolean {
  const before = readMarker(db);
  if (!before || !dataDir || liveSetup(db, dataDir) || !mayTake(db, before)) return false;
  const name = randomUUID();
  const folder = join(dataDir, LIVE_FOLDER, name);
  let added: { earlier: string | undefined } | null;
  try {
    const origin = makeScratchRepo(folder);
    added = transaction(db, () => {
      // Read again: from here on no other program can change it.
      const marker = readMarker(db);
      if (!marker || liveSetup(db, dataDir) || !mayTake(db, marker)) return null;
      const { code } = createJoinCode(db, now);
      spendJoinCode(db, code, now);
      const { machine_id, token } = registerMachine(db, {
        code, name: MACHINE_NAME, os: platform(), cores: cpus().length, mem_mb: Math.round(totalmem() / 1048576), version: RUNNER_VERSION,
      }, now);
      mkdirSync(dirname(tokenFile(folder)), { recursive: true });
      writeFileSync(tokenFile(folder), `${token}\n`, { mode: 0o600 });
      db.prepare("UPDATE projects SET machine_id=?, repo_url=?, main_branch='main' WHERE id=?").run(machine_id, origin, marker.live);
      // 'fast': the pace line follows the owner's real usage, which the made-up work does not add to.
      db.prepare(`UPDATE loops SET state='running', goal='fast', preset_id='prototype-crew', started_at=coalesce(started_at, ?),
          state_reason_code=NULL, state_reason_tech=NULL, state_reason_plain=NULL, state_reason_plain_by=NULL WHERE id=?`).run(now, marker.live);
      const live: LiveMarker = { ...marker, machines: [...marker.machines, machine_id], liveMachine: machine_id, liveFolder: name };
      db.prepare("UPDATE settings SET value=? WHERE key='sample_data'").run(JSON.stringify(live));
      return { earlier: marker.liveFolder };
    });
  } catch (e) {
    rmSync(folder, { recursive: true, force: true });
    throw e;
  }
  if (!added) {
    deleteFolder(dataDir, name);
    return false;
  }
  // A setup made again (its machine or key was lost) leaves no earlier folder behind.
  if (added.earlier) rmSync(join(dataDir, LIVE_FOLDER, added.earlier), { recursive: true, force: true });
  for (const watcher of watchers.get(db) ?? []) {
    watcher.seen();
    void watcher.sync();
  }
  return true;
}

// ---------- what happens every few minutes ----------

/**
 * The next figure of each made-up usage window: a little higher than the last, and low again once the window has ended.
 * Old made-up figures go; those of a real provider are never touched.
 */
function addUsage(db: DatabaseSync, marker: SampleMarker, now: number): void {
  const provider = marker.providers.find((id) => id.startsWith('sample-'));
  if (!provider) return;
  const newest = db.prepare('SELECT used_pct, resets_at, at FROM limit_samples WHERE provider_id=? AND "window"=? ORDER BY at DESC, rowid DESC LIMIT 1');
  const insert = db.prepare('INSERT INTO limit_samples (provider_id, "window", used_pct, resets_at, at) VALUES (?,?,?,?,?)');
  for (const { window, length, from, to } of WINDOWS) {
    const last = newest.get(provider, window) as { used_pct: number; resets_at: number | null; at: number } | undefined;
    if (!last || last.resets_at === null || last.resets_at <= now) {
      insert.run(provider, window, from, now + length, now);
      continue;
    }
    // The share of the time left that has passed since the last figure, of what is left to use.
    const passed = Math.max(0, (now - last.at) / (last.resets_at - last.at));
    const used = last.used_pct + Math.max(0, to - last.used_pct) * passed;
    insert.run(provider, window, Math.round(used * 100) / 100, last.resets_at, now);
  }
  db.prepare('DELETE FROM limit_samples WHERE provider_id=? AND at < ?').run(provider, now - USAGE_KEPT_MS);
}

/**
 * The tasks of the oldest made-up idea that has ended: each of them merged or dropped, with no job waiting or under way.
 * Null when no idea has.
 */
function oldestEnded(db: DatabaseSync, projectId: string): string[] | null {
  const idea = db.prepare(`SELECT i.task_ids FROM ideas i WHERE i.project_id=? AND instr(i.id, ?) = 1 AND i.task_ids <> '[]'
      AND NOT EXISTS (SELECT 1 FROM json_each(i.task_ids) x LEFT JOIN tasks t ON t.id = x.value
        WHERE t.id IS NULL OR t.stage NOT IN ('merged','dropped')
          OR EXISTS (SELECT 1 FROM jobs j WHERE j.task_id = t.id AND j.state IN ('queued','leased')))
    ORDER BY CAST(substr(i.id, ?) AS INTEGER) LIMIT 1`).get(projectId, IDEA_ID, IDEA_ID.length + 1) as { task_ids: string } | undefined;
  return idea ? JSON.parse(idea.task_ids) as string[] : null;
}

/**
 * The next made-up idea, already shaped into a task that waits for the product manager. With IDEA_COUNT of them there, the
 * oldest that has ended is removed first. Nothing when the live loop is not running, when the project was moved off the
 * sample's machine (made-up work must never reach a real AI provider) or when there is no room because none has ended.
 * Returns the project's key and the jobs of what was removed.
 */
function addIdea(db: DatabaseSync, { live: projectId, liveMachine }: LiveMarker, now: number): { key: string; removedJobs: string[] } | null {
  const project = db.prepare("SELECT p.key FROM projects p JOIN loops l ON l.id=p.id WHERE p.id=? AND p.machine_id=? AND l.state='running'")
    .get(projectId, liveMachine ?? null) as { key: string } | undefined;
  if (!project) return null;
  // Both numbers are read before anything is removed, so that neither an idea's id nor a task's is used twice.
  const { n } = db.prepare('SELECT coalesce(max(CAST(substr(id, ?) AS INTEGER)), 0) + 1 AS n FROM ideas WHERE instr(id, ?) = 1')
    .get(IDEA_ID.length + 1, IDEA_ID) as { n: number };
  const { seq } = db.prepare('SELECT coalesce(max(seq), 0) + 1 AS seq FROM tasks WHERE project_id=?').get(projectId) as { seq: number };
  const { had } = db.prepare('SELECT count(*) AS had FROM ideas WHERE project_id=? AND instr(id, ?) = 1').get(projectId, IDEA_ID) as { had: number };
  let removedJobs: string[] = [];
  if (had >= IDEA_COUNT) {
    const ended = oldestEnded(db, projectId);
    if (!ended) return null;
    removedJobs = ended.flatMap((task) => removeSampleTask(db, task) ?? []);
  }
  const id = `${IDEA_ID}${n}`;
  const text = sampleIdeas((n - 1) % IDEA_COUNT + 1);
  const taskId = `${project.key}-${seq}`;
  db.prepare("INSERT INTO ideas (id, project_id, text, state, task_ids, created_at) VALUES (?,?,?,'shaping',?,?)")
    .run(id, projectId, text, JSON.stringify([taskId]), now);
  db.prepare("INSERT INTO tasks (id, project_id, seq, title, body, source, source_ref, stage, stage_since, created_at, updated_at) VALUES (?,?,?,?,?,'idea',?,'triage',?,?,?)")
    .run(taskId, projectId, seq, text.replace(/\.$/, ''), text, id, now, now, now);
  setPhase(db, { id: taskId, project_id: projectId }, WAITING_PM, now);
  systemEvent(db, { at: now, projectId, taskId, kind: 'moved', text: words('idea_shaping', { id, taskId }), data: {} });
  // An earlier version said in the feed that no new idea would come. One just did.
  db.prepare("DELETE FROM events WHERE project_id=? AND text_code='sample_ideas_done'").run(projectId);
  return { key: project.key, removedJobs };
}

/**
 * Puts right data filled earlier: a sample loop that is 'stopping' though its project stands still would say so for ever,
 * so it is stopped. It leaves no Undo line. Returns true when it changed a loop.
 */
function stopStandingLoops(db: DatabaseSync): boolean {
  return transaction(db, () => {
    const stopping = db.prepare("SELECT project_id, state_reason_code AS code FROM loops WHERE id=project_id AND state='stopping'").all() as { project_id: string; code: string | null }[];
    const still = stopping.filter((l) => standsStill(db, l.project_id));
    const w = words('loop_stopped_ready');
    for (const { project_id, code } of still) {
      db.prepare("UPDATE loops SET state='stopped' WHERE id=?").run(project_id);
      // Another reason, such as a Finish-by date that came, is still true.
      if (code !== 'loop_stopping') continue;
      db.prepare("UPDATE loops SET state_reason_code=?, state_reason_tech=?, state_reason_plain=?, state_reason_plain_by='template' WHERE id=?")
        .run(w.code, w.tech, w.plain, project_id);
    }
    return still.length > 0;
  });
}

// ---------- the server's side ----------

/** A runner whose data is being removed reports nothing more: its key goes with the rows, so each report would be refused. */
function hush({ runner: { client } }: SampleRunner): void {
  client.events = async () => {};
  client.log = async (_job, _offset, text) => Buffer.byteLength(text);
  client.finish = async () => {};
}

export interface LiveSampleOptions {
  db: DatabaseSync;
  dataDir: string;
  /** The address the sample runner reaches this server at. */
  server: string;
  publish?: (message: StreamMessage) => void;
  now?: () => number;
  /** Runs `run` every `ms` and returns how to end that. Tests pass their own, so that they need not wait. */
  every?: (run: () => void, ms: number) => () => void;
  /** The same for the short timer that notices what another program did with the sample data. */
  watch?: (run: () => void, ms: number) => () => void;
  /** For the sample runner: how often it asks for work and how long each made-up piece of work takes. */
  pollMs?: number;
  workMs?: number;
}

export interface LiveSample {
  /**
   * Starts or ends the sample runner as the data says now. Settles when that is done, also when it failed: the failure is
   * reported, and tried again later.
   */
  sync(): Promise<void>;
  /** The sample runner at work, if there is one. */
  runner(): SampleRunner | undefined;
  /** Ends the timer and the sample runner for good; the data stays. */
  stop(): Promise<void>;
}

/** One LiveSample as removal and setup see it. */
interface Watcher {
  sync(): Promise<void>;
  /** The sample data as it is now was made by this process, which tells the screens itself. */
  seen(): void;
  /** The sample data was removed by this process: there is nothing left to try again. */
  removed(): void;
  /** For removal: ends the timer and the runner now; settles once it has let go of its folder. Null when none was at work. */
  halt(): Promise<unknown> | null;
}

/** Who works the sample data of each open database, so that setting it up and removing it reach them at once. */
const watchers = new WeakMap<DatabaseSync, Set<Watcher>>();

const everyTimer = (run: () => void, ms: number): (() => void) => {
  const timer = setInterval(run, ms);
  timer.unref();
  return () => clearInterval(timer);
};

/**
 * Keeps the sample runner going while there is sample data with a live project, and not otherwise. Data that was filled
 * before there was a live project gets one now. A step that fails is tried again after RETRY_AFTER_MS, until one succeeds,
 * the data is removed or stop() is called.
 */
export function startLiveSample(o: LiveSampleOptions): LiveSample {
  const { db, dataDir } = o;
  const now = o.now ?? Date.now;
  const publish = o.publish ?? (() => {});
  let running: { folder: string; handle: SampleRunner; cancel: () => void } | undefined;
  let starting = false;
  let closed = false;
  let chain: Promise<unknown> = Promise.resolve();
  let ending: Promise<unknown> = Promise.resolve();
  /** When the latest step failed, as long as no later one has succeeded. */
  let failedAt: number | null = null;
  /** A try after a failure is waiting or under way. */
  let retrying = false;
  /** How many times the screens were told that the sample data changed. */
  let told = 0;

  const tell = (): void => {
    if (closed) return;
    told++;
    for (const topic of SAMPLE_TOPICS) publish({ topic });
  };

  const tick = () => {
    try {
      const marker = readMarker(db);
      if (!marker) { void sync(); return; }
      const added = transaction(db, () => {
        addUsage(db, marker, now());
        return addIdea(db, marker, now());
      });
      for (const job of added?.removedJobs ?? []) rmSync(jobLogFolder(dataDir, job), { recursive: true, force: true });
      publish({ topic: 'events' }); // the moves feed and the meters
      if (added) for (const topic of ['plan', 'tasks', 'questions'] as const) publish({ topic, project: added.key });
    } catch (e) { report(e); }
  };

  /** For a runner that has let go: it may have written its folder again after a removal. The current setup's stays. */
  const clear = (folder: string): void => {
    const current = readMarker(db)?.liveFolder;
    if (!current || basename(folder) !== current) deleteFolder(dataDir, basename(folder));
  };

  /** Ends what is at work now. */
  const end = (): void => {
    if (!running) return;
    const { folder, handle, cancel } = running;
    running = undefined;
    cancel();
    ending = Promise.all([ending, handle.stop().then(() => clear(folder)).catch(report)]);
  };

  /** Keeps a runner that has just started as the one at work, or ends it when its setup is gone. */
  const adopt = async (handle: SampleRunner, live: Setup): Promise<void> => {
    try {
      // Removed or stopped while it was starting.
      if (closed || liveSetup(db, dataDir)?.folder !== live.folder) {
        if (!closed) hush(handle);
        await handle.stop();
        clear(live.folder);
        return;
      }
      // Jobs for any other address are refused, and the data folder may have moved since the setup. A project that the
      // owner has moved to another machine keeps the address it has.
      db.prepare('UPDATE projects SET repo_url=? WHERE id=? AND machine_id=?').run(handle.origin, live.projectId, live.machineId);
      running = { folder: live.folder, handle, cancel: (o.every ?? everyTimer)(tick, IDEA_EVERY_MS) };
    } catch (e) {
      // Nothing holds on to this runner, so it ends here: a later try must not start a second one beside it.
      await handle.stop();
      throw e;
    }
  };

  const step = async () => {
    if (closed) return;
    addLiveSample(db, dataDir, now());
    // After the setup, which says which machine is the live one.
    if (stopStandingLoops(db)) publish({ topic: 'loops' });
    const live = liveSetup(db, dataDir);
    if (running && running.folder !== live?.folder) {
      hush(running.handle); // its key went with the setup
      end();
    }
    if (running || !live) return;
    starting = true;
    try {
      const handle = await startSampleRunner({ folder: live.folder, server: o.server, name: MACHINE_NAME, pollMs: o.pollMs, workMs: o.workMs });
      await adopt(handle, live);
    } finally {
      starting = false;
    }
  };
  /** One step. A run of failures is reported once, and the screens are told when a later step ends it. */
  const attempt = async (): Promise<void> => {
    try { await step(); } catch (e) {
      if (failedAt === null) report(e);
      failedAt = now();
      return;
    }
    if (failedAt === null) return;
    failedAt = null;
    tell();
  };
  const sync = async (): Promise<void> => { chain = chain.then(attempt).catch(report); await chain; };

  // What this process last acted on. A change made by another program shows as a difference.
  let seen = markerText(db);
  let unreadable = false;
  const look = () => {
    let value: string | null;
    try { value = markerText(db); } catch (e) {
      if (!unreadable) report(e);
      unreadable = true;
      return;
    }
    unreadable = false;
    if (value !== seen) {
      seen = value;
      // The data changed, so the screens are told also when the step fails, and not twice when it ends a run of failures.
      const before = told;
      void sync().then(() => { if (told === before) tell(); }).catch(report);
      return;
    }
    if (failedAt === null || retrying || now() - failedAt < RETRY_AFTER_MS) return;
    retrying = true;
    void sync().finally(() => { retrying = false; });
  };
  const unwatch = (o.watch ?? everyTimer)(look, WATCH_EVERY_MS);

  const watcher: Watcher = {
    sync,
    seen: () => { seen = markerText(db); },
    removed: () => {
      seen = markerText(db);
      failedAt = null;
    },
    halt: () => {
      if (!running && !starting) return null;
      if (running) hush(running.handle);
      end();
      return Promise.all([chain, ending]);
    },
  };
  const set = watchers.get(db) ?? new Set<Watcher>();
  watchers.set(db, set.add(watcher));
  void sync();

  return {
    sync,
    runner: () => running?.handle,
    stop: async () => {
      closed = true;
      unwatch();
      set.delete(watcher);
      await chain;
      end();
      await ending;
    },
  };
}

/**
 * For removal, before the rows go: ends the timer and the sample runner. `discard` then deletes the scratch folder and
 * the sample jobs' logs, once the runner has let go of them; `resume` starts again whatever the data still asks for.
 */
export function stopLiveSample(db: DatabaseSync): { discard(): void; resume(): void } {
  const marker = readMarker(db);
  const before = markerText(db);
  const location = db.location();
  const dataDir = location ? dirname(location) : null;
  const jobs = marker
    ? db.prepare('SELECT id FROM jobs WHERE project_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(marker.projects)) as { id: string }[]
    : [];
  const watching = [...watchers.get(db) ?? []];
  const stopping = watching.map((w) => w.halt()).filter((p) => p !== null);
  const discard = () => {
    if (!dataDir) return;
    for (const { id } of jobs) rmSync(jobLogFolder(dataDir, id), { recursive: true, force: true });
    if (marker?.liveFolder) deleteFolder(dataDir, marker.liveFolder);
  };
  return {
    discard: () => { if (stopping.length) void Promise.all(stopping).then(discard).catch(report); else discard(); },
    resume: () => {
      // Only a removal that happened counts: one that found nothing must not hide what another program did.
      const changed = markerText(db) !== before;
      for (const w of watching) {
        if (changed) w.removed();
        void w.sync();
      }
    },
  };
}
