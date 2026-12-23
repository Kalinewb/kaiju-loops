import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { BUSY_WORDS, migrate, openData } from '../server/db.ts';
import { LATEST_VERSION } from '../server/migrations/index.ts';
import { sampleIsPresent } from '../server/engine/sample.ts';

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'cli.ts');
const NAMES = 'Northwind Shop, Ledger API, Pocket Notes';

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-cli-sample-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Runs the command as its own program with a clean environment. */
function cli(dir: string, ...args: string[]) {
  const env = { PATH: process.env.PATH ?? '', VIBMNGR_DATA: dir };
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 120_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function present(dir: string): boolean {
  const db = openData(dir);
  try { return sampleIsPresent(db); } finally { db.close(); }
}

test('fill, status, a second fill refused, remove, status', (t) => {
  const dir = tempDir(t);

  const none = cli(dir, 'sample', '--status');
  assert.equal(none.code, 0, none.err);
  assert.equal(none.out, 'There is no sample data.\n');

  const filled = cli(dir, 'sample');
  assert.equal(filled.code, 0, filled.err);
  const added = /Sample data was added: 3 projects and (\d+) tasks\./.exec(filled.out);
  assert.ok(added && Number(added[1]) > 0, filled.out);
  assert.ok(filled.out.includes(NAMES), filled.out);
  assert.ok(filled.out.includes('within a few seconds') && !filled.out.includes('restart'), filled.out);
  assert.equal(present(dir), true);

  // No server runs here, so nothing has been added since the fill.
  const there = cli(dir, 'sample', '--status');
  assert.equal(there.code, 0, there.err);
  assert.equal(there.out, `Sample data is present: 3 projects and ${added[1]} tasks (${NAMES}).\n`);

  const again = cli(dir, 'sample');
  assert.equal(again.code, 1, again.out);
  assert.equal(again.err, 'Sample data is already there, so nothing was added.\n');

  const removed = cli(dir, 'sample', '--remove');
  assert.equal(removed.code, 0, removed.err);
  assert.equal(removed.out, `Sample data was removed: 3 projects and ${added[1]} tasks.\nThe projects: ${NAMES}.\n`);
  assert.equal(present(dir), false);
  assert.equal(cli(dir, 'sample', '--status').out, 'There is no sample data.\n');

  const twice = cli(dir, 'sample', '--remove');
  assert.equal(twice.code, 1, twice.out);
  assert.equal(twice.err, 'There is no sample data, so nothing was removed.\n');
});

test('a mistyped option changes nothing and lists the commands', (t) => {
  const dir = tempDir(t);
  for (const args of [['--remvoe'], ['--status', '--remove']]) {
    const r = cli(dir, 'sample', ...args);
    assert.equal(r.code, 1, r.out);
    assert.ok(r.err.includes('nothing was changed'), r.err);
    assert.ok(r.err.includes('sample --remove'), r.err);
  }
  assert.equal(present(dir), false);
});

test('the list of commands names sample', (t) => {
  const r = cli(tempDir(t));
  assert.equal(r.code, 0, r.err);
  for (const command of ['sample', 'sample --remove', 'sample --status']) {
    assert.match(r.out, new RegExp(`^ +node server/cli\\.ts ${command}  `, 'm'), r.out);
  }
});

/** Runs `run` while another connection holds the write lock. */
function whileLocked(dir: string, run: () => void): void {
  const other = new DatabaseSync(join(dir, 'vibmngr.db'));
  other.exec('BEGIN IMMEDIATE');
  try { run(); } finally {
    other.exec('ROLLBACK');
    other.close();
  }
}

function assertBusy(r: ReturnType<typeof cli>, stopped: string): void {
  assert.equal(r.code, 1, r.out);
  assert.equal(r.err, `${stopped}. ${BUSY_WORDS} Then run this command again.\n`);
}

test('a busy database gives the plain busy sentence and exit 1, for fill and for remove', (t) => {
  const dir = tempDir(t);
  // Open it once through the command, so that the next runs need no write before their own.
  assert.equal(cli(dir, 'sample', '--status').code, 0);
  whileLocked(dir, () => assertBusy(cli(dir, 'sample'), 'No sample data was added'));
  assert.equal(present(dir), false);

  assert.equal(cli(dir, 'sample').code, 0);
  whileLocked(dir, () => assertBusy(cli(dir, 'sample', '--remove'), 'No sample data was removed'));
  assert.equal(present(dir), true);
});

test('data from an older version that is held elsewhere gives the busy sentence while opening', (t) => {
  const dir = tempDir(t);
  const db = new DatabaseSync(join(dir, 'vibmngr.db'));
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db, LATEST_VERSION - 1);
  db.close();
  whileLocked(dir, () => {
    const r = cli(dir, 'sample');
    assert.equal(r.code, 1, r.out);
    assert.ok(r.err.includes('No sample data was added') && r.err.includes(BUSY_WORDS), r.err);
  });
});
