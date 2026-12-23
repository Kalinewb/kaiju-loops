// Old whole copies from before an update are cleared away; the newest 10 and the last of each data version stay.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { keepCopyBeforeUpdate, migrate, UPDATE_COPIES, userVersion } from '../server/db.ts';
import { LATEST_VERSION } from '../server/migrations/index.ts';
import { removeOldUpdateCopies } from '../server/old-update-copies.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WAIT_MS = 20_000;

function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-old-copies-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The name of the copy made on day `day` of January 2020. */
const named = (day: number, counter = '') => `vibmngr-2020-01-${String(day).padStart(2, '0')}T03-04-05-678Z${counter}.db`;
const days = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => named(from + i));

/** The header of a database of this schema version, which is all the clearing reads. */
function header(version: number): Buffer {
  const bytes = Buffer.alloc(100);
  bytes.write('SQLite format 3\0');
  bytes.writeUInt32BE(version, 60);
  return bytes;
}

function put(dir: string, names: string[], content: Buffer | string = header(7)): void {
  mkdirSync(join(dir, UPDATE_COPIES), { recursive: true });
  for (const name of names) writeFileSync(join(dir, UPDATE_COPIES, name), content);
}

const left = (dir: string) => readdirSync(join(dir, UPDATE_COPIES)).sort();

test('the 10 newest copies of one version stay and older ones go', (t) => {
  const dir = folder(t);
  put(dir, days(1, 13));
  removeOldUpdateCopies(dir);
  assert.deepEqual(left(dir), days(4, 13));
  removeOldUpdateCopies(dir); // exactly 10: none goes
  assert.deepEqual(left(dir), days(4, 13));
});

test('the newest copy of an earlier version stays, however old', (t) => {
  const dir = folder(t);
  put(dir, days(1, 3), header(6));
  put(dir, days(4, 15));
  removeOldUpdateCopies(dir);
  assert.deepEqual(left(dir), [named(3), ...days(6, 15)]);
});

test('copies of the same time are ordered by their counter as a number', (t) => {
  const dir = folder(t);
  const same = [named(1), named(1, '-2'), named(1, '-10')];
  put(dir, [...same, ...days(2, 9)]); // room for two of the three
  removeOldUpdateCopies(dir);
  assert.deepEqual(left(dir), [named(1, '-10'), named(1, '-2'), ...days(2, 9)].sort());
  put(dir, [named(10)]); // room for one
  removeOldUpdateCopies(dir);
  assert.deepEqual(left(dir), [named(1, '-10'), ...days(2, 10)].sort());
});

test('what is not surely a whole copy stays, however old, and does not count', (t) => {
  const dir = folder(t);
  put(dir, days(11, 20));
  const short = header(7).subarray(0, 63);
  const otherStart = header(7);
  otherStart[15] = 1;
  put(dir, ['notes.db', `my-${named(1)}`, `${named(1)}.old`, `${named(2)}.incomplete`, `${named(2)}-journal`, 'target.db']);
  put(dir, [named(3)], 'not a database');
  put(dir, [named(4)], short);
  put(dir, [named(5)], otherStart);
  const at = (name: string) => join(dir, UPDATE_COPIES, name);
  symlinkSync(at('target.db'), at(named(6)));
  mkdirSync(at(named(7)));
  writeFileSync(join(at(named(7)), 'inside'), 'logins');
  for (const name of left(dir)) if (name !== named(6)) utimesSync(at(name), new Date(0), new Date(0));
  const before = left(dir);
  const logged = t.mock.method(console, 'error', () => {});

  removeOldUpdateCopies(dir);

  assert.deepEqual(left(dir), before);
  assert.ok(lstatSync(at(named(6))).isSymbolicLink());
  assert.deepEqual(readdirSync(at(named(7))), ['inside']);
  assert.equal(logged.mock.callCount(), 0);
});

test('a copy that cannot be read or removed is logged and does not stop the rest', { skip: process.getuid?.() === 0 && 'root may do anything' }, (t) => {
  const dir = folder(t);
  put(dir, days(1, 13));
  const logged = t.mock.method(console, 'error', () => {});
  const copies = join(dir, UPDATE_COPIES);
  chmodSync(join(copies, named(1)), 0); // unreadable: stays
  removeOldUpdateCopies(dir);
  assert.equal(logged.mock.callCount(), 1);
  assert.deepEqual(left(dir), [named(1), ...days(4, 13)]);

  put(dir, days(2, 3));
  chmodSync(copies, 0o500);
  try { removeOldUpdateCopies(dir); } finally { chmodSync(copies, 0o700); }
  assert.equal(logged.mock.callCount(), 4, 'the unreadable one again, and both removals were tried');
});

test('real copies are cleared by the same rule, and those left open with their data', (t) => {
  const dir = folder(t);
  const db = new DatabaseSync(join(dir, 'vibmngr.db'));
  t.after(() => db.close());
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('CREATE TABLE kept (n INTEGER)');
  let n = 0;
  const copy = () => {
    db.prepare('INSERT INTO kept VALUES (?)').run(++n);
    const made = keepCopyBeforeUpdate(dir, `code ${n}`);
    assert.ok(made);
    return made.slice(join(dir, UPDATE_COPIES).length + 1);
  };
  // The real schema, first one version behind, beside the table that shows what each copy holds.
  migrate(db, LATEST_VERSION - 1);
  const older = [copy(), copy(), copy()];
  migrate(db);
  const newer = Array.from({ length: 12 }, copy);
  const logged = t.mock.method(console, 'error', () => {});

  removeOldUpdateCopies(dir);

  const expected = [older[2]!, ...newer.slice(2)];
  assert.deepEqual(left(dir), [...expected].sort()); // also: no -wal, -shm or -journal file
  assert.equal(logged.mock.callCount(), 0);
  const look = folder(t); // opened elsewhere, so that looking adds nothing to the copies folder
  for (const [i, name] of expected.entries()) {
    copyFileSync(join(dir, UPDATE_COPIES, name), join(look, name));
    const opened = new DatabaseSync(join(look, name));
    try {
      assert.equal(userVersion(opened), i === 0 ? LATEST_VERSION - 1 : LATEST_VERSION);
      assert.equal((opened.prepare('SELECT max(n) AS n FROM kept').get() as { n: number }).n, i === 0 ? 3 : i + 5);
    } finally { opened.close(); }
  }
});

test('a missing folder is silent; a file in its place is logged once', (t) => {
  const dir = folder(t);
  const logged = t.mock.method(console, 'error', () => {});
  removeOldUpdateCopies(dir);
  removeOldUpdateCopies(join(dir, 'not-there'));
  assert.equal(logged.mock.callCount(), 0);
  writeFileSync(join(dir, UPDATE_COPIES), 'in the way');
  removeOldUpdateCopies(dir);
  assert.equal(logged.mock.callCount(), 1);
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

test('a started server removes the surplus copies', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-old-copies-'));
  let stop = async () => {};
  t.after(async () => { await stop(); rmSync(dir, { recursive: true, force: true }); });
  // A password first, so that the start adds no sample data.
  const set = spawnSync(process.execPath, [join(root, 'server', 'cli.ts'), 'set-password'], {
    cwd: dir, encoding: 'utf8', timeout: WAIT_MS,
    env: { PATH: process.env.PATH ?? '', VIBMNGR_DATA: dir, VIBMNGR_NEW_PASSWORD: 'a long enough password' },
  });
  assert.equal(set.status, 0, set.stderr);
  put(dir, days(1, 13), header(LATEST_VERSION));
  const child = spawn(process.execPath, [join(root, 'server', 'index.ts')], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? '', HOST: '127.0.0.1', PORT: String(await freePort()), VIBMNGR_DATA: dir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const exited = new Promise((ok) => child.once('exit', ok));
  stop = async () => { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; } };

  // This start may have made its own copy too, so count rather than name what is left.
  const deadline = Date.now() + WAIT_MS;
  while (left(dir).length > 10) {
    assert.equal(child.exitCode, null, `exited: ${out}`);
    if (Date.now() > deadline) assert.fail(`the old copies are still there: ${out}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(left(dir).length, 10);
  assert.deepEqual(days(1, 3).filter((name) => left(dir).includes(name)), []);
});
