import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NEWER_DATA_WORDS, codeFingerprint, isBusy, openDataOrStop, openDb } from '../server/db.ts';
import { LATEST_VERSION } from '../server/migrations/index.ts';

const STOPPED = 'VibMngr did not start';
const AGAIN = 'start VibMngr again';

const tempDir = () => mkdtempSync(join(tmpdir(), 'vibmngr-open-'));

/** Runs openDataOrStop with console.error and process.exit mocked; returns the exit code and the printed lines. */
function run(t: TestContext, dir: string): { code: number | undefined; lines: string[] } {
  const lines: string[] = [];
  const codes: number[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
  t.mock.method(process, 'exit', (code?: number) => {
    codes.push(code as number);
    throw new Error('exit called');
  });
  try {
    openDataOrStop(dir, STOPPED, AGAIN);
  } catch (e) {
    if (!(e instanceof Error) || e.message !== 'exit called') throw e;
  }
  assert.equal(codes.length, 1, 'the program ends exactly once');
  return { code: codes[0], lines };
}

test('newer data: says so, shows details and leaves the file byte for byte as it was', (t) => {
  const dir = tempDir();
  const file = join(dir, 'vibmngr.db');
  const db = openDb(file);
  db.exec(`PRAGMA user_version = ${LATEST_VERSION + 1}`);
  db.close();
  const before = readFileSync(file);

  const { code, lines } = run(t, dir);

  assert.equal(code, 1);
  // The safety copy notice may come first; the problem and its details are the last two lines.
  const problem = lines.indexOf(`${STOPPED}. ${NEWER_DATA_WORDS}`);
  assert.ok(problem >= 0, 'the newer-data sentence is printed exactly');
  assert.ok(lines[problem + 1]?.startsWith('Details: '), 'a Details line follows');
  assert.deepEqual(readFileSync(file), before);
});

test('a damaged file: plain words, two lines, nothing changed and no copy folder', (t) => {
  const dir = tempDir();
  const file = join(dir, 'vibmngr.db');
  writeFileSync(file, 'this is just some text, not a database at all\n'.repeat(20));
  const before = readFileSync(file);

  const { code, lines } = run(t, dir);

  assert.equal(code, 1);
  assert.equal(lines.length, 2, 'no stack trace');
  assert.match(lines[0], /VibMngr could not open its data file/);
  assert.match(lines[0], /Nothing was changed/);
  assert.match(lines[0], /Do not delete that file/);
  assert.match(lines[0], /backup copy/);
  assert.ok(lines[0].endsWith(`${AGAIN}.`));
  assert.ok(lines[1].startsWith('Details: '));
  assert.match(lines[1], /not a database/);
  assert.deepEqual(readFileSync(file), before);
  assert.equal(existsSync(join(dir, 'pre-update-copies')), false);
});

test('no safety copy can be made: says so, names a folder, leaves the database alone', (t) => {
  const dir = tempDir();
  const file = join(dir, 'vibmngr.db');
  openDb(file).close();
  writeFileSync(join(dir, 'pre-update-copies'), 'a plain file where the folder should be');
  const before = readFileSync(file);

  const { code, lines } = run(t, dir);

  assert.equal(code, 1);
  assert.match(lines[0], /nothing was changed, because VibMngr could not make a safety copy of your data first/);
  assert.match(lines[0], /pre-update-copies is a folder \(not a file\)/);
  assert.ok(lines[0].endsWith(`${AGAIN}.`));
  assert.deepEqual(readFileSync(file), before);
});

test('a data folder that is a file: says it could not use the folder', (t) => {
  const base = tempDir();
  const dir = join(base, 'data');
  writeFileSync(dir, 'not a folder');

  const { code, lines } = run(t, dir);

  assert.equal(code, 1);
  assert.ok(lines[0].includes(`VibMngr could not use its data folder ${dir}`));
  assert.match(lines[0], /is not a file/);
  assert.ok(lines[1].startsWith('Details: '));
});

test('codeFingerprint follows server/ and shared/ but not web/', () => {
  const root = tempDir();
  for (const folder of ['shared', 'server', 'server/engine', 'web']) mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, 'shared/a.ts'), 'one');
  writeFileSync(join(root, 'server/b.ts'), 'two');
  writeFileSync(join(root, 'web/c.ts'), 'three');

  const first = codeFingerprint(root);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(codeFingerprint(root), first);

  writeFileSync(join(root, 'web/c.ts'), 'three changed');
  assert.equal(codeFingerprint(root), first, 'web/ does not count');

  writeFileSync(join(root, 'shared/a.ts'), 'one changed');
  const afterShared = codeFingerprint(root);
  assert.notEqual(afterShared, first);

  writeFileSync(join(root, 'server/b.ts'), 'two changed');
  const afterServer = codeFingerprint(root);
  assert.notEqual(afterServer, afterShared);

  writeFileSync(join(root, 'server/engine/new.ts'), 'brand new');
  assert.notEqual(codeFingerprint(root), afterServer);
});

test('isBusy is true for SQLite busy and locked, also in extended form', () => {
  for (const errcode of [5, 6, 261, 262]) assert.equal(isBusy({ errcode }), true, `errcode ${errcode}`);
  for (const value of [{ errcode: 0 }, { errcode: 1 }, { errcode: 11 }, { errcode: 14 }, null, undefined, {}, { errcode: '5' }]) {
    assert.equal(isBusy(value), false, JSON.stringify(value));
  }
});
