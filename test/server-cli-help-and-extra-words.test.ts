// The list says what each command does, set-password takes no further word, and a failure while asking is said plainly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openData } from '../server/db.ts';
import { Auth } from '../server/auth.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(HERE, '..', 'server', 'cli.ts');
const helper = (name: string) => pathToFileURL(join(HERE, 'helpers', name)).href;
const REFUSED = 'Nothing can be typed after set-password, so nothing was changed. Run set-password on its own, and it then asks for the password.';
const FAILED = 'No password was saved because something unexpected went wrong.';
const OLD = 'old-throwaway-password';
const MADE_UP = 'made-up-throwaway-password';

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-cli-help-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Runs the command as its own program with a clean environment. */
function cli(dir: string, args: string[], opts: { password?: string; imports?: string[] } = {}) {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', VIBMNGR_DATA: dir };
  if (opts.password !== undefined) env.VIBMNGR_NEW_PASSWORD = opts.password;
  const imports = (opts.imports ?? []).flatMap((name) => ['--import', helper(name)]);
  const r = spawnSync(process.execPath, [...imports, CLI, ...args], { env, input: '', encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function dataWithPassword(t: { after(fn: () => void): void }): string {
  const dir = tempDir(t);
  const db = openData(dir);
  new Auth(db).setPassword(OLD);
  db.close();
  return dir;
}

function assertOldPasswordOnly(dir: string): void {
  const db = openData(dir);
  try {
    const auth = new Auth(db);
    assert.equal(auth.check(OLD), true);
    assert.equal(auth.check(MADE_UP), false);
  } finally {
    db.close();
  }
}

test('the list has one line for each command, typed in full, with a sentence after it', (t) => {
  const r = cli(tempDir(t), ['help']);
  assert.equal(r.code, 0, r.err);
  const [title, ...lines] = r.out.trimEnd().split('\n');
  assert.equal(title, 'Commands:');
  const commands = lines.map((line) => {
    const parts = /^ +node server\/cli\.ts (.+?) {2,}([A-Z][^.]+\.)$/.exec(line);
    assert.ok(parts, line);
    return parts[1];
  });
  assert.deepEqual(commands, ['set-password', 'sample', 'sample --remove', 'sample --status']);
});

test('a word after set-password is refused, makes no data folder and is not repeated', (t) => {
  const dir = join(tempDir(t), 'data');
  const list = cli(dir, ['help']).out;
  for (const extra of [['--help'], [MADE_UP], ['two', MADE_UP], ['']]) {
    for (const password of [undefined, MADE_UP]) {
      const r = cli(dir, ['set-password', ...extra], { password });
      assert.equal(r.code, 1, r.out + r.err);
      assert.equal(r.err, `${REFUSED}\n${list}`);
      assert.equal(r.out, '');
      assert.equal(existsSync(dir), false);
    }
  }
});

test('a refused set-password leaves an existing password working', (t) => {
  const dir = dataWithPassword(t);
  for (const [extra, password] of [['--help', undefined], [MADE_UP, undefined], [MADE_UP, MADE_UP]] as const) {
    const r = cli(dir, ['set-password', extra], { password });
    assert.equal(r.code, 1, r.out + r.err);
    assert.ok(!(r.out + r.err).includes(MADE_UP), r.out + r.err);
  }
  assertOldPasswordOnly(dir);
});

for (const [name, imports] of [['piped input', ['broken-question.ts']], ['a terminal', ['pretend-terminal.ts', 'broken-question.ts']]] as const) {
  test(`a failure while asking (${name}) is said in plain words with one Details line`, (t) => {
    const dir = dataWithPassword(t);
    const r = cli(dir, ['set-password'], { imports: [...imports] });
    assert.equal(r.code, 1, r.out + r.err);
    assert.equal(r.err, `${FAILED}\nDetails: the terminal could not be read\n`);
    assert.doesNotMatch(r.out + r.err, /^\s*at /m);
    assertOldPasswordOnly(dir);
  });
}
