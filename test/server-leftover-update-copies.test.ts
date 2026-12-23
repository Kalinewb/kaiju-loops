// The unfinished files a stop during an update leaves in pre-update-copies/ are removed after a day, and nothing else is.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeLeftoverCopies } from '../server/leftover-copies.ts';
import { keepCopyBeforeUpdate, openData, UPDATE_COPIES } from '../server/db.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WAIT_MS = 20_000;
const HOUR = 60 * 60_000;

const WHOLE = `${UPDATE_COPIES}/vibmngr-2020-01-02T03-04-05-678Z.db`;
const COUNTED = WHOLE.replace('.db', '-2.db');
const LEFTOVERS = [WHOLE, COUNTED, WHOLE.replace('.db', '-3.db')]
  .flatMap((name) => [`${name}.incomplete`, `${name}.incomplete-journal`]);

// lstat, so that a link counts as there whatever it points to.
const there = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-update-leftovers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeOld(path: string, age: number) {
  const then = new Date(Date.now() - age);
  utimesSync(path, then, then);
}

/** Writes a file last changed `age` ago. */
function put(dir: string, name: string, age = 48 * HOUR): string {
  const path = join(dir, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'logins');
  makeOld(path, age);
  return path;
}

test('old unfinished files, counted ones too, and their journals are removed', (t) => {
  const dir = folder(t);
  const paths = LEFTOVERS.map((name) => put(dir, name));
  removeLeftoverCopies(dir, Date.now());
  assert.deepEqual(paths.filter(there), []);
});

test('the copies before an update wait a day, the other copies an hour', (t) => {
  const dir = folder(t);
  const young = [put(dir, `${WHOLE}.incomplete`, 23 * HOUR), put(dir, `${WHOLE}.incomplete-journal`, 23 * HOUR)];
  const old = [
    put(dir, `${COUNTED}.incomplete`, 25 * HOUR),
    put(dir, `${COUNTED}.incomplete-journal`, 25 * HOUR),
    put(dir, 'daily-copies/vibmngr-2020-01-02.db.incomplete', 2 * HOUR),
    put(dir, 'manual-copies/vibmngr-2020-01-02T03-04-05-678Z.db.incomplete', 2 * HOUR),
  ];
  removeLeftoverCopies(dir, Date.now());
  assert.deepEqual(young.filter(there), young);
  assert.deepEqual(old.filter(there), []);
});

test('whole copies, other names, links and folders all stay', (t) => {
  const dir = folder(t);
  const kept = [
    WHOLE, COUNTED, `${WHOLE}-journal`, `${WHOLE}.incomplete.old`,
    `${UPDATE_COPIES}/notes.db.incomplete`, `${UPDATE_COPIES}/my-${basename(WHOLE)}.incomplete`,
    `${UPDATE_COPIES}/vibmngr-2020-01-02.db.incomplete`,
  ].map((name) => put(dir, name));
  const target = put(dir, 'elsewhere.db');
  const link = join(dir, WHOLE.replace('.db', '-7.db.incomplete'));
  symlinkSync(target, link);
  const sub = join(dir, WHOLE.replace('.db', '-8.db.incomplete'));
  const inside = put(sub, 'inside');
  makeOld(sub, 48 * HOUR);

  removeLeftoverCopies(dir, Date.now() + 48 * HOUR); // later, so that the link itself is old too
  const all = [...kept, target, link, sub, inside];
  assert.deepEqual(all.filter(there), all);
});

test('the unfinished names are the ones a copy before an update really gets', (t) => {
  const dir = folder(t);
  openData(dir, () => {}, 'first').close();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() }); // one time for both, so that the second gets a counter
  const unfinished = ['second', 'third'].map((fingerprint) => {
    const copy = keepCopyBeforeUpdate(dir, fingerprint);
    assert.ok(copy);
    renameSync(copy, `${copy}.incomplete`); // as a stop before the rename would have left it
    makeOld(`${copy}.incomplete`, 48 * HOUR);
    return `${copy}.incomplete`;
  });
  assert.match(unfinished[1]!, /Z-2\.db\.incomplete$/);
  removeLeftoverCopies(dir, Date.now());
  assert.deepEqual(unfinished.filter(there), []);
});

test('a file where the folder belongs is logged once, and the other folders are still cleared', (t) => {
  const dir = folder(t);
  const logged = t.mock.method(console, 'error', () => {});
  put(dir, UPDATE_COPIES);
  const others = [
    put(dir, 'daily-copies/vibmngr-2020-01-02.db.incomplete'),
    put(dir, 'manual-copies/vibmngr-2020-01-02T03-04-05-678Z.db.incomplete'),
  ];
  removeLeftoverCopies(dir, Date.now());
  assert.equal(logged.mock.callCount(), 1);
  assert.deepEqual(others.filter(there), []);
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

test('a started server removes an old unfinished copy from before an update and keeps the whole ones', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-update-leftovers-'));
  let stop = async () => {};
  t.after(async () => { await stop(); rmSync(dir, { recursive: true, force: true }); });
  // A password first, so that the start adds no sample data.
  const set = spawnSync(process.execPath, [join(root, 'server', 'cli.ts'), 'set-password'], {
    cwd: dir, encoding: 'utf8', timeout: WAIT_MS,
    env: { PATH: process.env.PATH ?? '', VIBMNGR_DATA: dir, VIBMNGR_NEW_PASSWORD: 'a long enough password' },
  });
  assert.equal(set.status, 0, set.stderr);
  const whole = [put(dir, WHOLE), put(dir, COUNTED)];
  const left = put(dir, `${WHOLE.replace('.db', '-3.db')}.incomplete`);

  const child = spawn(process.execPath, [join(root, 'server', 'index.ts')], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? '', HOST: '127.0.0.1', PORT: String(await freePort()), VIBMNGR_DATA: dir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const exited = new Promise((ok) => child.once('exit', ok));
  stop = async () => { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; } };

  const deadline = Date.now() + WAIT_MS;
  while (there(left) || !out.includes('VibMngr listening on')) {
    assert.equal(child.exitCode, null, `exited. stdout: ${out} stderr: ${err}`);
    assert.ok(Date.now() < deadline, `not removed in ${WAIT_MS} ms. stdout: ${out} stderr: ${err}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.deepEqual(whole.filter(there), whole);
});
