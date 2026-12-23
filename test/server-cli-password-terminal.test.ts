// set-password typed in a terminal: nothing typed is written back, and Ctrl+C or Ctrl+D saves nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openData } from '../server/db.ts';
import { Auth } from '../server/auth.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(HERE, '..', 'server', 'cli.ts');
const TERMINAL = pathToFileURL(join(HERE, 'helpers', 'pretend-terminal.ts')).href;
const PROMPT = 'New password (at least 12 characters; nothing shows while you type): ';
const SAVED = 'Password saved. All existing logins were signed out.';
const STOPPED = 'No password was saved. To choose one, run this command again.';
const SHORT = 'Password must be at least 12 characters.';
const TYPED = 'typed-throwaway-password';

/** Runs set-password on an empty data folder, with `keys` typed into what it takes for a terminal. */
function type(t: { after(fn: () => void): void }, keys: string) {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-cli-terminal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH ?? '', VIBMNGR_DATA: dir };
  const r = spawnSync(process.execPath, ['--import', TERMINAL, CLI, 'set-password'], { env, input: keys, encoding: 'utf8', timeout: 60_000 });
  const db = openData(dir);
  try {
    const auth = new Auth(db);
    return { code: r.status, out: r.stdout, err: r.stderr, set: auth.hasPassword(), saved: auth.check(TYPED) };
  } finally {
    db.close();
  }
}

test('a typed password is saved and is shown nowhere', (t) => {
  const r = type(t, `${TYPED}\r`);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.out, `${PROMPT}\n${SAVED}\n`);
  assert.ok(!r.err.includes(TYPED), r.err);
  assert.equal(r.saved, true);
});

for (const [name, key] of [['Ctrl+C', '\x03'], ['Ctrl+D', '\x04']] as const) {
  test(`${name} saves no password and says so`, (t) => {
    const r = type(t, key);
    assert.equal(r.code, 130, r.out + r.err);
    assert.ok(r.out.startsWith(PROMPT), r.out);
    assert.ok(r.err.includes(STOPPED), r.err);
    assert.ok(!r.out.includes(SAVED), r.out);
    assert.equal(r.set, false);
  });
}

test('Ctrl+C after some typing shows none of it', (t) => {
  const r = type(t, `${TYPED}\x03`);
  assert.equal(r.code, 130, r.out + r.err);
  assert.ok(!(r.out + r.err).includes(TYPED), r.out + r.err);
  assert.equal(r.set, false);
});

test('a too short typed password gets the length sentence and is not shown', (t) => {
  const r = type(t, 'tiny-pw\r');
  assert.equal(r.code, 1, r.out + r.err);
  assert.equal(r.err, `${SHORT} ${STOPPED}\n`);
  assert.equal(r.out, `${PROMPT}\n`);
  assert.equal(r.set, false);
});
