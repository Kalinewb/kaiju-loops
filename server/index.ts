import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { openDataOrStop, details } from './db.ts';
import { listenProblem, portFrom, UNEXPECTED } from './start-errors.ts';
import { Auth, DEFAULT_SESSION_DAYS, sessionDaysNotice } from './auth.ts';
import { createApp } from './app.ts';
import { seedPresets } from './presets-seed.ts';
import { safetyCopy as copyNow, listSafetyCopies } from './backup.ts';
import { dailyCopies } from './daily-copies.ts';
import { removeLeftoverCopies } from './leftover-copies.ts';
import { removeOldUpdateCopies } from './old-update-copies.ts';
import { Hub } from './stream.ts';
import { startLeaseSweeper } from './engine/leases.ts';
import { removeOldLogs } from './engine/old-logs.ts';
import { startLiveSample } from './engine/sample-live.ts';
import { fillOnFirstStart } from './engine/sample.ts';
import { PASSWORD_HELP_TEXT } from '../shared/passwordHelp.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = resolve(process.env.VIBMNGR_DATA ?? join(root, 'data'));
// Keeps a copy in data/pre-update-copies/ first when this code has not opened the data before.
const db = openDataOrStop(dataDir, 'VibMngr did not start', 'start VibMngr again');
// The built-in teams are data, not schema: added when missing, never overwritten.
seedPresets(db);

/** Says in plain words why VibMngr could not start, without a stack trace, and ends the program. */
function stop(problem: string, e: unknown): never {
  console.error(problem);
  console.error(details(e));
  process.exit(1);
}
// Anything not foreseen while starting. Removed once VibMngr listens, so later errors behave as before.
const unexpected = (e: unknown) => stop(UNEXPECTED, e);
process.on('uncaughtException', unexpected);

function runningCommit(): string {
  if (process.env.VIBMNGR_COMMIT) return process.env.VIBMNGR_COMMIT;
  // A ZIP download has no .git: running git would print its error, may ask a Mac to install tools,
  // and inside someone else's repository would report their commit.
  if (!existsSync(join(root, '.git'))) return 'unknown';
  try { return execFileSync('git', ['-c', `safe.directory=${root}`, '-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return 'unknown'; }
}
const version: string = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version ?? 'unknown';

const auth = new Auth(db, Number(process.env.VIBMNGR_SESSION_DAYS ?? DEFAULT_SESSION_DAYS));
const sessionNotice = sessionDaysNotice(process.env.VIBMNGR_SESSION_DAYS);
if (sessionNotice) console.warn(sessionNotice);
// An installation that was in use before gets the sample data once; a new one stays empty.
fillOnFirstStart(db, { hasPassword: auth.hasPassword(), now: Date.now() });
const hub = new Hub();
// Open screens read the copies again when one is made, or a failure comes or goes.
const copies = dailyCopies({ db, dataDir, changed: () => hub.publish({ topic: 'loops' }) });
const app = createApp({
  db, auth, hub,
  trustedProxies: (process.env.VIBMNGR_TRUSTED_PROXIES ?? '').split(',').map((x) => x.trim().replace(/^::ffff:/, '')).filter(Boolean),
  webDir: join(root, 'dist', 'web'),
  copyNow: () => copyNow(db, dataDir),
  manualCopies: () => listSafetyCopies(dataDir),
  dailyCopies: copies,
  dataDir,
  version, commit: runningCommit(),
});

const port = portFrom(process.env.PORT);
const host = process.env.HOST ?? '0.0.0.0';
if (port === null) stop(listenProblem('ERR_SOCKET_BAD_PORT', host, NaN), new Error(`PORT is "${process.env.PORT}"`));
const cannotListen = (e: NodeJS.ErrnoException) => stop(listenProblem(e.code, host, port), e);
const server = serve({ fetch: app.fetch, port, hostname: host }, () => {
  server.off('error', cannotListen);
  process.off('uncaughtException', unexpected);
  console.log(`VibMngr listening on http://${host}:${port}`);
  if (!auth.hasPassword()) console.warn(`No password is set yet. To choose one:\n${PASSWORD_HELP_TEXT}`);
  // One copy a day, always. unref: the timer never keeps VibMngr running.
  startLeaseSweeper(app.engine); // every 15 s; a job whose lease ran out while the server was off gets one lease length to be heard
  // First, what a stop in the middle of a copy left behind is removed. It never throws.
  const keepCopies = () => {
    removeLeftoverCopies(dataDir, Date.now());
    void copies.run();
  };
  keepCopies();
  // Once is enough: a new copy from before an update is only made at a start, and this start's is whole by now.
  removeOldUpdateCopies(dataDir);
  setInterval(keepCopies, 60 * 60_000).unref();
  // Job logs of long finished work go, now and every hour. It never throws.
  const removeLogs = () => removeOldLogs(db, dataDir, Date.now());
  removeLogs();
  setInterval(removeLogs, 60 * 60_000).unref();
  runLiveSample((server.address() as AddressInfo).port);
});
server.once('error', cannotListen);

/** The sample data's live project runs inside the server, for as long as the sample data is there and VibMngr runs. */
function runLiveSample(at: number): void {
  // Listening everywhere includes this computer's own address.
  const self = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host;
  const live = startLiveSample({ db, dataDir, server: `http://${self}:${at}`, publish: (m) => hub.publish(m) });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      // The sample runner reports what it was doing, then the signal does what it always did. A second one does not wait.
      const waited = new Promise((done) => setTimeout(done, 5000));
      void Promise.race([live.stop(), waited]).finally(() => {
        process.kill(process.pid, signal);
        // Only reached where the signal is ignored, as for the first program of a container.
        setTimeout(() => process.exit(0), 500);
      });
    });
  }
}
