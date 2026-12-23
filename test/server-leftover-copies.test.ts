// The unfinished files a stop in the middle of a safety copy leaves behind are removed, and nothing else is.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { removeLeftoverCopies } from '../server/leftover-copies.ts';
import { listSafetyCopies } from '../server/backup.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SHORT_HOUR = pathToFileURL(join(root, 'test', 'helpers', 'short-hourly-interval.ts')).href;
const WAIT_MS = 20_000;
const MINUTE = 60_000;

const DAILY = 'daily-copies/vibmngr-2020-01-02.db';
const MANUAL = 'manual-copies/vibmngr-2020-01-02T03-04-05-678Z.db';
/** Every unfinished name VibMngr makes, in both folders. */
const LEFTOVERS = [DAILY, DAILY.replace('.db', '-2.db'), MANUAL, MANUAL.replace('.db', '-3.db')]
  .flatMap((name) => [`${name}.incomplete`, `${name}.incomplete-journal`]);

// lstat, so that a link counts as there whatever it points to.
const there = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-leftovers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Writes a file last changed `age` ago. */
function put(dir: string, name: string, age = 120 * MINUTE): string {
  const path = join(dir, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'logins');
  const then = new Date(Date.now() - age);
  utimesSync(path, then, then);
  return path;
}

test('old unfinished files and their journals are removed from both folders', (t) => {
  const dir = folder(t);
  const paths = LEFTOVERS.map((name) => put(dir, name));
  removeLeftoverCopies(dir, Date.now());
  assert.deepEqual(paths.filter(there), []);
});

test('a file written less than an hour ago stays', (t) => {
  const dir = folder(t);
  const fresh = [put(dir, `${DAILY}.incomplete`, MINUTE), put(dir, `${MANUAL}.incomplete`, MINUTE), put(dir, `${MANUAL}.incomplete-journal`, 59 * MINUTE)];
  removeLeftoverCopies(dir, Date.now());
  assert.deepEqual(fresh.filter(there), fresh);
});

test('whole copies, other names, other folders, links and folders all stay', (t) => {
  const dir = folder(t);
  const kept = [
    DAILY, MANUAL, `${DAILY}-journal`,
    'daily-copies/notes.db.incomplete', `${DAILY}.incomplete.old`, `daily-copies/my-${DAILY.split('/')[1]}.incomplete`,
    'manual-copies/vibmngr-mine.db.incomplete',
    // Each folder only has its own kind of name.
    `daily-copies/${MANUAL.split('/')[1]}.incomplete`, `manual-copies/${DAILY.split('/')[1]}.incomplete`,
    `pre-update-copies/${DAILY.split('/')[1]}.incomplete`, `${DAILY.split('/')[1]}.incomplete`,
  ].map((name) => put(dir, name));
  const target = put(dir, 'elsewhere.db');
  const link = join(dir, DAILY.replace('.db', '-7.db.incomplete'));
  symlinkSync(target, link);
  const sub = join(dir, `${MANUAL}.incomplete`);
  const inside = put(sub, 'inside');
  utimesSync(sub, new Date(0), new Date(0));

  removeLeftoverCopies(dir, Date.now() + 120 * MINUTE); // later, so that the link itself is old too
  const all = [...kept, target, link, sub, inside];
  assert.deepEqual(all.filter(there), all);
});

test('what cannot be removed is logged and does not stop the rest', { skip: process.getuid?.() === 0 && 'root may remove anything' }, (t) => {
  const dir = folder(t);
  const stuck = [put(dir, `${DAILY}.incomplete`), put(dir, `${DAILY}.incomplete-journal`)];
  const free = put(dir, `${MANUAL}.incomplete`);
  const logged = t.mock.method(console, 'error', () => {});
  chmodSync(join(dir, 'daily-copies'), 0o500);
  try { removeLeftoverCopies(dir, Date.now()); } finally { chmodSync(join(dir, 'daily-copies'), 0o700); }
  assert.deepEqual(stuck.filter(there), stuck);
  assert.equal(logged.mock.callCount(), 2, 'both were tried');
  assert.equal(there(free), false);
});

test('a missing folder is no error, and something else in its place is logged', (t) => {
  const dir = folder(t);
  const logged = t.mock.method(console, 'error', () => {});
  removeLeftoverCopies(dir, Date.now());
  removeLeftoverCopies(join(dir, 'not-there'), Date.now());
  assert.equal(logged.mock.callCount(), 0);

  put(dir, 'daily-copies'); // a file where the folder belongs
  const free = put(dir, `${MANUAL}.incomplete`);
  removeLeftoverCopies(dir, Date.now());
  assert.equal(logged.mock.callCount(), 1);
  assert.equal(there(free), false);
});

test('an unfinished file or a link with a copy\'s name is not listed as a copy', (t) => {
  const dir = folder(t);
  put(dir, `${MANUAL}.incomplete`);
  put(dir, `${MANUAL}.incomplete-journal`);
  symlinkSync(put(dir, 'elsewhere.db'), join(dir, MANUAL));
  assert.deepEqual(listSafetyCopies(dir), []);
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

async function until(what: string, look: () => boolean, told: () => string) {
  const deadline = Date.now() + WAIT_MS;
  while (!look()) {
    if (Date.now() > deadline) assert.fail(`not seen in ${WAIT_MS} ms: ${what}. ${told()}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Runs server/index.ts on the data folder. It is killed, and the folder removed, when the test ends. */
async function start(t: TestContext, nodeArgs: string[], before: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-leftovers-'));
  let stop = async () => {};
  t.after(async () => { await stop(); rmSync(dir, { recursive: true, force: true }); });
  // A password first, so that the start adds no sample data.
  const set = spawnSync(process.execPath, [join(root, 'server', 'cli.ts'), 'set-password'], {
    cwd: dir, encoding: 'utf8', timeout: WAIT_MS,
    env: { PATH: process.env.PATH ?? '', VIBMNGR_DATA: dir, VIBMNGR_NEW_PASSWORD: 'a long enough password' },
  });
  assert.equal(set.status, 0, set.stderr);
  before(dir);
  const child = spawn(process.execPath, [...nodeArgs, join(root, 'server', 'index.ts')], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? '', HOST: '127.0.0.1', PORT: String(await freePort()), VIBMNGR_DATA: dir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const exited = new Promise((ok) => child.once('exit', ok));
  stop = async () => { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; } };
  const told = () => `stdout: ${out} stderr: ${err}`;
  await until('the listening line', () => {
    assert.equal(child.exitCode, null, `exited before listening. ${told()}`);
    return out.includes('VibMngr listening on');
  }, told);
  return { dir, told };
}

test('a started server removes an old unfinished copy at once', async (t) => {
  // No shortened hour: only the call made at start can remove it here.
  const s = await start(t, [], (dir) => put(dir, `${DAILY}.incomplete`));
  await until('the unfinished file gone', () => !there(join(s.dir, `${DAILY}.incomplete`)), s.told);
});

test('a started server removes an unfinished copy from its hourly timer', async (t) => {
  const s = await start(t, ['--import', SHORT_HOUR], () => {});
  // The first daily copy comes after the removal made at start, so what is added now is left to the timer.
  await until('the first daily copy', () => existsSync(join(s.dir, 'daily-copies')), s.told);
  const path = put(s.dir, `${MANUAL}.incomplete`);
  await until('the unfinished file gone', () => !there(path), s.told);
});
