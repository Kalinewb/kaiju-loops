// Job logs are removed 30 days after their work is finished, and kept in every other case.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openDb } from '../server/db.ts';
import { createJob } from '../server/engine/jobs.ts';
import { removeOldLogs } from '../server/engine/old-logs.ts';
import { addTask, all, joinMachine, seedProject } from './helpers/engine.ts';
import { until } from './helpers/settle.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SHORT_HOUR = pathToFileURL(join(root, 'test', 'helpers', 'short-hourly-interval.ts')).href;
const DAY = 24 * 60 * 60_000;
const NOW = Date.parse('2027-03-01T12:00:00Z');

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-old-logs-'));
  const db = openDb(join(dir, 'vibmngr.db'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const machine = joinMachine(db, 'Laptop');
  seedProject(db, machine.machine_id);
  let seq = 1;

  /** A task that has been in `stage` for `days` days. */
  function task(stage: string, days: number): string {
    const id = `N-${++seq}`;
    addTask(db, id, seq, { stage });
    db.prepare('UPDATE tasks SET stage_since=? WHERE id=?').run(NOW - days * DAY, id);
    return id;
  }
  /** The folder of a log, last written `days` days before NOW. */
  function folder(name: string, days: number): string {
    const path = join(dir, 'logs', name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'job.log'), 'text');
    const at = new Date(NOW - days * DAY);
    utimesSync(join(path, 'job.log'), at, at);
    utimesSync(path, at, at);
    return path;
  }
  /** A job with a log. `ended` is days before NOW, or null for no end time. */
  function job(ended: number | null, o: { taskId?: string; state?: string } = {}): string {
    const id = createJob(db, { kind: o.taskId ? 'build' : 'role', projectId: 'p1', taskId: o.taskId, machineId: machine.machine_id }, NOW - 90 * DAY);
    db.prepare('UPDATE jobs SET state=?, ended_at=? WHERE id=?').run(o.state ?? 'done', ended === null ? null : NOW - ended * DAY, id);
    return folder(id, 90);
  }
  return { dir, db, task, folder, job };
}

test('the log of a merged or dropped task goes once the task and the job are both more than 30 days old', (t) => {
  const s = setup(t);
  const gone = [s.job(31, { taskId: s.task('merged', 31) }), s.job(31, { taskId: s.task('dropped', 31), state: 'failed' }), s.job(40, { taskId: s.task('merged', 40), state: 'lost' })];
  const kept = [
    s.job(29, { taskId: s.task('merged', 40) }),
    s.job(30, { taskId: s.task('merged', 40) }),
    s.job(60, { taskId: s.task('merged', 29) }), // closed recently, the job is old
    s.job(60, { taskId: s.task('dropped', 2) }),
  ];
  removeOldLogs(s.db, s.dir, NOW);
  for (const path of gone) assert.ok(!existsSync(path), path);
  for (const path of kept) assert.ok(existsSync(join(path, 'job.log')), path);
});

test('an open task keeps every log, and so does a job that is queued, leased or has no end time', (t) => {
  const s = setup(t);
  const kept = ['triage', 'ready', 'building', 'held'].map((stage) => s.job(90, { taskId: s.task(stage, 90) }));
  for (const state of ['queued', 'leased']) kept.push(s.job(90, { state }), s.job(null, { state }), s.job(90, { state, taskId: s.task('merged', 90) }));
  kept.push(s.job(null), s.job(null, { taskId: s.task('merged', 90) }));
  removeOldLogs(s.db, s.dir, NOW);
  for (const path of kept) assert.ok(existsSync(join(path, 'job.log')), path);
});

test('the log of a job without a task goes 30 days after the job ended', (t) => {
  const s = setup(t);
  const gone = s.job(31);
  const kept = s.job(29);
  removeOldLogs(s.db, s.dir, NOW);
  assert.ok(!existsSync(gone));
  assert.ok(existsSync(kept));
});

test('a folder without a job goes only when it and everything in it was written more than 30 days ago', (t) => {
  const s = setup(t);
  const gone = s.folder('no-such-job', 31);
  const young = s.folder('young', 29);
  const fresh = s.folder('old-folder-new-file', 31);
  utimesSync(join(fresh, 'job.log'), new Date(NOW - DAY), new Date(NOW - DAY));
  removeOldLogs(s.db, s.dir, NOW);
  assert.ok(!existsSync(gone));
  assert.ok(existsSync(young));
  assert.ok(existsSync(fresh));
});

test('a link, a loose file, another name and everything outside logs are left alone', (t) => {
  const s = setup(t);
  const outside = join(s.dir, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'job.log'), 'keep');
  const old = new Date(NOW - 90 * DAY);
  utimesSync(join(outside, 'job.log'), old, old);
  utimesSync(outside, old, old);
  const unsafe = s.folder('not.a.job id', 90);
  const link = join(s.dir, 'logs', 'a-link');
  symlinkSync(outside, link);
  lutimesSync(link, old, old);
  const loose = join(s.dir, 'logs', 'loose');
  writeFileSync(loose, 'x');
  utimesSync(loose, old, old);
  removeOldLogs(s.db, s.dir, NOW);
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.ok(existsSync(join(outside, 'job.log')));
  assert.ok(existsSync(loose));
  assert.ok(existsSync(unsafe));
});

test('a logs folder that is a link is not followed, and a missing one is fine', (t) => {
  const s = setup(t);
  const errors = t.mock.method(console, 'error', () => {});
  removeOldLogs(s.db, s.dir, NOW);
  const elsewhere = join(s.dir, 'elsewhere');
  mkdirSync(join(elsewhere, 'old'), { recursive: true });
  const old = new Date(NOW - 90 * DAY);
  utimesSync(join(elsewhere, 'old'), old, old);
  symlinkSync(elsewhere, join(s.dir, 'logs'));
  removeOldLogs(s.db, s.dir, NOW);
  assert.ok(existsSync(join(elsewhere, 'old')));
  assert.equal(errors.mock.callCount(), 0);
});

test('a folder that cannot be removed is written to the error output and the others still go', (t) => {
  const s = setup(t);
  const errors = t.mock.method(console, 'error', () => {});
  const paths = ['a-first', 'b-stuck', 'c-last'].map((name) => s.folder(name, 31));
  removeOldLogs(s.db, s.dir, NOW, (path) => {
    if (path === paths[1]) throw new Error('busy');
    rmSync(path, { recursive: true });
  });
  assert.deepEqual(paths.map((p) => existsSync(p)), [false, true, false]);
  assert.equal(errors.mock.callCount(), 1);
  assert.ok(String(errors.mock.calls[0].arguments[0]).includes(paths[1]));
});

test('it never throws, and changes no row', (t) => {
  const s = setup(t);
  s.job(31, { taskId: s.task('merged', 31) });
  s.job(31);
  const rows = () => [all(s.db, 'SELECT * FROM jobs ORDER BY id'), all(s.db, 'SELECT * FROM tasks ORDER BY id')];
  const before = rows();
  removeOldLogs(s.db, s.dir, NOW);
  assert.deepEqual(rows(), before);

  const errors = t.mock.method(console, 'error', () => {});
  s.folder('left', 31);
  const closed = openDb(join(s.dir, 'closed.db'));
  closed.close();
  assert.doesNotThrow(() => removeOldLogs(closed, s.dir, NOW));
  assert.equal(errors.mock.callCount(), 1);
});

/** A port nothing listens on right now. */
function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = net.createServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => ok(port));
    });
  });
}

/** A fresh data folder for the real server, with a way to put an old log in it and to start it. */
function serverData(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-old-logs-start-'));
  const stops: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    for (const stop of stops) await stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const env = { PATH: process.env.PATH ?? '', VIBMNGR_DATA: dir };
  // A chosen password, so that the start adds no sample data.
  const set = spawnSync(process.execPath, [join(root, 'server', 'cli.ts'), 'set-password'], {
    cwd: dir, encoding: 'utf8', timeout: 20_000, env: { ...env, VIBMNGR_NEW_PASSWORD: 'a long enough password' },
  });
  assert.equal(set.status, 0, set.stderr);
  const oldLog = (name: string) => {
    const path = join(dir, 'logs', name);
    mkdirSync(path, { recursive: true });
    const old = new Date(Date.now() - 31 * DAY);
    utimesSync(path, old, old);
    return path;
  };
  const start = async (nodeArgs: string[] = []) => {
    const child = spawn(process.execPath, [...nodeArgs, join(root, 'server', 'index.ts')], {
      cwd: dir, env: { ...env, HOST: '127.0.0.1', PORT: String(await freePort()) }, stdio: 'ignore',
    });
    const exited = new Promise((ok) => child.once('exit', ok));
    stops.push(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; } });
  };
  return { dir, oldLog, start };
}

test('a started server removes an old log at start', async (t) => {
  const s = serverData(t);
  const atStart = s.oldLog('at-start');
  const young = join(s.dir, 'logs', 'young');
  mkdirSync(young);
  // No shortened timer here: only the removal at start can take the log away.
  await s.start();
  await until(() => !existsSync(atStart), 'the old log removed at start', { limitMs: 20_000 });
  assert.ok(existsSync(young));
});

test('a started server removes old logs again from its hourly timer', async (t) => {
  const s = serverData(t);
  const atStart = s.oldLog('at-start');
  await s.start(['--import', SHORT_HOUR]);
  await until(() => !existsSync(atStart), 'the old log removed at start', { limitMs: 20_000 });
  // Written after the removal at start, so only the timer can take it away.
  const later = s.oldLog('later');
  await until(() => !existsSync(later), 'a later old log removed by the timer', { limitMs: 20_000 });
});
