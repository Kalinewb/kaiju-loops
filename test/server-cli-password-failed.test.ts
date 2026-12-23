// set-password when saving fails for a reason nobody expected: plain words, a Details line, and nothing changed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openData } from '../server/db.ts';
import { Auth } from '../server/auth.ts';

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'cli.ts');
const FAILED = 'No password was saved because something unexpected went wrong.';
const OLD = 'old-throwaway-password';
const NEW = 'new-throwaway-password';

/** Runs the command as its own program with a clean environment. */
function cli(dir: string, password: string) {
  const env = { PATH: process.env.PATH ?? '', VIBMNGR_DATA: dir, VIBMNGR_NEW_PASSWORD: password };
  const r = spawnSync(process.execPath, [CLI, 'set-password'], { env, input: '', encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/**
 * A data folder with a password and one login, where the database itself refuses to save another password. A trigger
 * does that, and not file permissions, so that it also fails for root.
 */
function dataThatRefuses(t: { after(fn: () => void): void }): { dir: string; token: string } {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-cli-failed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openData(dir);
  const auth = new Auth(db);
  auth.setPassword(OLD);
  const { token } = auth.createSession();
  db.exec("CREATE TRIGGER refuse_password BEFORE UPDATE OF password_hash ON users BEGIN SELECT RAISE(ABORT, 'the write was refused'); END");
  db.close();
  return { dir, token };
}

test('an unexpected failure is said in plain words with a Details line, and nothing changes', (t) => {
  const { dir, token } = dataThatRefuses(t);
  const r = cli(dir, NEW);
  assert.equal(r.code, 1, r.out + r.err);
  const lines = r.err.trimEnd().split('\n');
  assert.equal(lines.length, 2, r.err);
  assert.equal(lines[0], FAILED);
  assert.match(lines[1]!, /^Details: .*the write was refused/);
  const all = r.out + r.err;
  assert.doesNotMatch(all, /\n\s+at /);
  assert.ok(!all.includes('Password saved') && !all.includes(NEW), all);

  const db = openData(dir);
  try {
    db.exec('DROP TRIGGER refuse_password');
    const auth = new Auth(db);
    assert.equal(auth.check(OLD), true);
    assert.equal(auth.check(NEW), false);
    assert.equal(auth.validSession(token), true);
  } finally {
    db.close();
  }
});

test('a password that is too short says so and what to do', (t) => {
  const r = cli(dataThatRefuses(t).dir, 'short');
  assert.equal(r.code, 1, r.out + r.err);
  assert.equal(r.err, 'Password must be at least 12 characters. No password was saved. To choose one, run this command again.\n');
});
