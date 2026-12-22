// The sample project that runs live, so that the board, the tests and the meters move with no AI key. One sample project
// (the marker's `live`) gets a scratch repository under the data folder and a machine of its own, and the server process
// works it with the sample runner (runner/sample-runner.ts), which holds the fake provider only. Every few minutes a
// made-up idea arrives, as one the owner shaped would, and the usage meters rise a little.
//
// addLiveSample writes the setup once; startLiveSample is what the server process runs: it starts and stops the sample
// runner and its timer as the data says, so a restart picks up where it was. stopLiveSample is for removal.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, platform, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { RUNNER_VERSION } from '../../runner/index.ts';
import { makeScratchRepo, sampleIdeas, startSampleRunner } from '../../runner/sample-runner.ts';
import type { SampleRunner } from '../../runner/sample-runner.ts';
import type { StreamMessage } from '../../shared/api.ts';
import { words } from '../../shared/words.ts';
import { details, transaction } from '../db.ts';
import { setPhase } from './apply.ts';
import { createJoinCode, registerMachine, spendJoinCode } from './machines.ts';
import { readSampleMarker } from './sample-projects.ts';
import type { SampleMarker } from './sample-projects.ts';
import { systemEvent } from './system-event.ts';
import { WAITING_PM } from './waiting.ts';

/** How often a made-up idea arrives. */
export const IDEA_EVERY_MS = 3 * 60_000;
/** How many made-up ideas there are (sampleIdeas). After the last, no more arrive. */
export const IDEA_COUNT = 12;
const IDEA_ID = 'sample-live-idea-';
/** In the data folder: one folder for each live setup, with its scratch repository and the sample runner's own files. */
export const LIVE_FOLDER = 'sample-live';
const MACHINE_NAME = 'Live sample machine';

const IDEAS_DONE = {
  code: 'sample_ideas_done',
  tech: `live sample: all ${IDEA_COUNT} made-up ideas were added, the timer adds no more`,
  plain: `All ${IDEA_COUNT} made-up ideas have arrived, so no new one will come.`,
};

const HOUR = 3_600_000;
/** The made-up usage: how long each window lasts, what it starts from after a reset and where it is by the next one. */
const WINDOWS = [
  { window: 'five_hour', length: 5 * HOUR, from: 2, to: 90 },
  { window: 'week', length: 7 * 24 * HOUR, from: 2, to: 90 },
] as const;

/** The sample marker with what the live setup adds to it. */
type LiveMarker = SampleMarker & { liveMachine?: string; liveFolder?: string };
interface Setup { projectId: string; folder: string }

const readMarker = (db: DatabaseSync): LiveMarker | null => readSampleMarker(db);
const tokenFile = (folder: string) => join(folder, 'home', 'token');

function report(e: unknown): void {
  console.warn(`The live sample stopped working, so the sample projects may stand still.\n${details(e)}`);
}

/** The live setup, when all of it is there: the project, its machine and that machine's key. */
function liveSetup(db: DatabaseSync, dataDir: string): Setup | null {
  const marker = readMarker(db);
  if (!marker?.liveMachine || !marker.liveFolder) return null;
  const folder = join(dataDir, LIVE_FOLDER, marker.liveFolder);
  const there = db.prepare('SELECT 1 FROM projects p, machines m WHERE p.id=? AND m.id=?').get(marker.live, marker.liveMachine);
  return there && existsSync(tokenFile(folder)) ? { projectId: marker.live, folder } : null;
}

/**
 * Makes the sample project live: its repository becomes a scratch one under the data folder, it moves to a machine of its
 * own that joins with a fresh join code, and its loop runs with the Prototype crew. The other sample projects stay where
 * they are. Returns false, and changes nothing, without sample data or when it is live already.
 */
export function addLiveSample(db: DatabaseSync, dataDir: string, now: number): boolean {
  const marker = readMarker(db);
  if (!marker || !dataDir || liveSetup(db, dataDir)) return false;
  if (!db.prepare('SELECT 1 FROM projects WHERE id=?').get(marker.live)) return false;
  const name = randomUUID();
  const folder = join(dataDir, LIVE_FOLDER, name);
  try {
    const origin = makeScratchRepo(folder);
    transaction(db, () => {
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
          state_reason_code=NULL, state_reason_tech=NULL, state_reason_plain=NULL, state_reason_plain_by=NULL WHERE project_id=?`).run(now, marker.live);
      const live: LiveMarker = { ...marker, machines: [...marker.machines, machine_id], liveMachine: machine_id, liveFolder: name };
      db.prepare("UPDATE settings SET value=? WHERE key='sample_data'").run(JSON.stringify(live));
    });
  } catch (e) {
    rmSync(folder, { recursive: true, force: true });
    throw e;
  }
  // A setup made again (its machine or key was lost) leaves no earlier folder behind.
  if (marker.liveFolder) rmSync(join(dataDir, LIVE_FOLDER, marker.liveFolder), { recursive: true, force: true });
  for (const watcher of watchers.get(db) ?? []) void watcher.sync();
  return true;
}

// ---------- what happens every few minutes ----------

/** The next figure of each made-up usage window: a little higher than the last, and low again once the window has ended. */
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
}

/**
 * The next made-up idea, already shaped into a task that waits for the product manager. Nothing when the live loop is not
 * running or all have arrived. The last one says so in the moves feed. Returns the project's key when one was added.
 */
function addIdea(db: DatabaseSync, projectId: string, now: number): string | null {
  const project = db.prepare("SELECT p.key FROM projects p JOIN loops l ON l.project_id=p.id WHERE p.id=? AND l.state='running'").get(projectId) as { key: string } | undefined;
  if (!project) return null;
  const { had } = db.prepare('SELECT count(*) AS had FROM ideas WHERE project_id=? AND instr(id, ?) = 1').get(projectId, IDEA_ID) as { had: number };
  if (had >= IDEA_COUNT) return null;
  const n = had + 1;
  const id = `${IDEA_ID}${n}`;
  const text = sampleIdeas(n);
  const { seq } = db.prepare('SELECT coalesce(max(seq), 0) + 1 AS seq FROM tasks WHERE project_id=?').get(projectId) as { seq: number };
  const taskId = `${project.key}-${seq}`;
  db.prepare("INSERT INTO ideas (id, project_id, text, state, task_ids, created_at) VALUES (?,?,?,'shaping',?,?)")
    .run(id, projectId, text, JSON.stringify([taskId]), now);
  db.prepare("INSERT INTO tasks (id, project_id, seq, title, body, source, source_ref, stage, stage_since, created_at, updated_at) VALUES (?,?,?,?,?,'idea',?,'triage',?,?,?)")
    .run(taskId, projectId, seq, text.replace(/\.$/, ''), text, id, now, now, now);
  setPhase(db, { id: taskId, project_id: projectId }, WAITING_PM, now);
  systemEvent(db, { at: now, projectId, taskId, kind: 'moved', text: words('idea_shaping', { id, taskId }), data: {} });
  if (n === IDEA_COUNT) systemEvent(db, { at: now, projectId, taskId: null, kind: 'moved', text: IDEAS_DONE, data: {} });
  return project.key;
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
  /** For the sample runner: how often it asks for work and how long each made-up piece of work takes. */
  pollMs?: number;
  workMs?: number;
}

export interface LiveSample {
  /** Starts or ends the sample runner as the data says now. Settles when that is done. */
  sync(): Promise<void>;
  /** The sample runner at work, if there is one. */
  runner(): SampleRunner | undefined;
  /** Ends the timer and the sample runner for good; the data stays. */
  stop(): Promise<void>;
}

/** One LiveSample as removal and setup see it. */
interface Watcher {
  sync(): Promise<void>;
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
 * before there was a live project gets one now.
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

  const tick = () => {
    try {
      const marker = readMarker(db);
      if (!marker) { void sync(); return; }
      const key = transaction(db, () => {
        addUsage(db, marker, now());
        return addIdea(db, marker.live, now());
      });
      publish({ topic: 'events' }); // the moves feed and the meters
      if (key) for (const topic of ['plan', 'tasks'] as const) publish({ topic, project: key });
    } catch (e) { report(e); }
  };

  /** Ends what is at work now. */
  const end = (): void => {
    if (!running) return;
    const { handle, cancel } = running;
    running = undefined;
    cancel();
    ending = Promise.all([ending, handle.stop().catch(report)]);
  };

  const step = async () => {
    if (closed) return;
    addLiveSample(db, dataDir, now());
    const live = liveSetup(db, dataDir);
    if (running && running.folder !== live?.folder) end();
    if (running || !live) return;
    starting = true;
    try {
      const handle = await startSampleRunner({ folder: live.folder, server: o.server, name: MACHINE_NAME, pollMs: o.pollMs, workMs: o.workMs });
      // Removed or stopped while it was starting.
      if (closed || liveSetup(db, dataDir)?.folder !== live.folder) { await handle.stop(); return; }
      // Jobs for any other address are refused, and the data folder may have moved since the setup.
      db.prepare('UPDATE projects SET repo_url=? WHERE id=?').run(handle.origin, live.projectId);
      running = { folder: live.folder, handle, cancel: (o.every ?? everyTimer)(tick, IDEA_EVERY_MS) };
    } finally {
      starting = false;
    }
  };
  const sync = async (): Promise<void> => { chain = chain.then(step).catch(report); await chain; };

  const watcher: Watcher = {
    sync,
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
  const location = db.location();
  const dataDir = location ? dirname(location) : null;
  const jobs = marker
    ? db.prepare('SELECT id FROM jobs WHERE project_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(marker.projects)) as { id: string }[]
    : [];
  const watching = [...watchers.get(db) ?? []];
  const stopping = watching.map((w) => w.halt()).filter((p) => p !== null);
  const discard = () => {
    if (!dataDir) return;
    for (const { id } of jobs) rmSync(join(dataDir, 'logs', id), { recursive: true, force: true });
    if (!marker?.liveFolder) return;
    rmSync(join(dataDir, LIVE_FOLDER, marker.liveFolder), { recursive: true, force: true });
    try { rmdirSync(join(dataDir, LIVE_FOLDER)); } catch { /* a newer setup is in it */ }
  };
  return {
    discard: () => { if (stopping.length) void Promise.all(stopping).then(discard).catch(report); else discard(); },
    resume: () => { for (const w of watching) void w.sync(); },
  };
}
