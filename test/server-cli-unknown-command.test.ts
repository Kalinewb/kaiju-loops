// A command that does not exist says that nothing was changed, and neither it nor the list of commands opens the data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { migrate, openData } from '../server/db.ts';
import { LATEST_VERSION } from '../server/migrations/index.ts';
import { Auth } from '../server/auth.ts';

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'cli.ts');
const LIST = [
  'Commands:',
  '  node server/cli.ts set-password      Chooses a new password and signs out every login.',
  '  node server/cli.ts sample            Adds the sample data.',
  '  node server/cli.ts sample --remove   Removes the sample data.',
  '  node server/cli.ts sample --status   Says whether sample data is there.',
  '',
].join('\n');
const REFUSED = `That is not a command, so nothing was changed.\n${LIST}`;
const OLD = 'old-throwaway-password';
const MADE_UP = 'made-up-throwaway-password';

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-cli-unknown-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Runs the command as its own program with a clean environment. */
function cli(dir: string, args: string[], password?: string) {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', VIBMNGR_DATA: dir };
  if (password !== undefined) env.VIBMNGR_NEW_PASSWORD = password;
  const r = spawnSync(process.execPath, [CLI, ...args], { env, input: '', encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('an unknown command says that nothing was changed, repeats nothing typed and makes no data folder', (t) => {
  const dir = join(tempDir(t), 'data');
  for (const typed of ['set-pasword', 'Sample', MADE_UP]) {
    const r = cli(dir, [typed]);
    assert.equal(r.code, 1, typed);
    assert.equal(r.err, REFUSED, typed);
    assert.equal(r.out, '', typed);
    assert.equal(existsSync(dir), false, typed);
  }
});

test('an unknown command leaves data of an older version as it was, with no copy of it', (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'vibmngr.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db, LATEST_VERSION - 1);
  db.close();
  const before = readdirSync(dir).sort();

  const r = cli(dir, ['set-pasword']);
  assert.equal(r.code, 1, r.out + r.err);
  assert.deepEqual(readdirSync(dir).sort(), before);
  const after = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal((after.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, LATEST_VERSION - 1);
  } finally {
    after.close();
  }
});

test('no command, help, --help and -h list the commands, exit 0 and make no data folder', (t) => {
  const dir = join(tempDir(t), 'data');
  for (const args of [[], ['help'], ['--help'], ['-h']]) {
    const r = cli(dir, args);
    assert.equal(r.code, 0, `${args}: ${r.err}`);
    assert.equal(r.out, LIST, `${args}`);
    assert.equal(r.err, '', `${args}`);
    assert.equal(existsSync(dir), false, `${args}`);
  }
});

test('a mistyped set-password with a new password given leaves the old one working', (t) => {
  const dir = tempDir(t);
  const db = openData(dir);
  new Auth(db).setPassword(OLD);
  db.close();

  const r = cli(dir, ['set-pasword'], MADE_UP);
  assert.equal(r.code, 1, r.out + r.err);
  assert.equal(r.err, REFUSED);

  const again = openData(dir);
  try {
    const auth = new Auth(again);
    assert.equal(auth.check(OLD), true);
    assert.equal(auth.check(MADE_UP), false);
  } finally {
    again.close();
  }
});
