// Asking `sample` for help lists the commands, as plain help does, and neither opens nor changes the data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'cli.ts');

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-cli-sample-help-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Runs the command as its own program with a clean environment. */
function cli(dir: string, args: string[]) {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', VIBMNGR_DATA: dir };
  const r = spawnSync(process.execPath, [CLI, ...args], { env, input: '', encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** Every file in the data folder with what is in it. */
const contents = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => join(entry.parentPath, entry.name))
  .sort()
  .map((file) => [file, readFileSync(file).toString('base64')]);

/** A data folder with the sample projects in it, and what `sample --status` says about it. */
function dataWithSample(t: { after(fn: () => void): void }): { dir: string; status: string } {
  const dir = tempDir(t);
  const filled = cli(dir, ['sample']);
  assert.equal(filled.code, 0, filled.err);
  const status = cli(dir, ['sample', '--status']);
  assert.match(status.out, /^Sample data is present: /);
  return { dir, status: status.out };
}

test('sample --help, sample -h and sample help give the output of help and make no data folder', (t) => {
  const dir = join(tempDir(t), 'data');
  const help = cli(dir, ['help']);
  assert.equal(help.code, 0, help.err);
  for (const word of ['--help', '-h', 'help']) {
    const r = cli(dir, ['sample', word]);
    assert.equal(r.code, 0, `${word}: ${r.err}`);
    assert.equal(r.out, help.out, word);
    assert.equal(r.err, '', word);
    assert.equal(existsSync(dir), false, word);
  }
});

test('sample --help changes nothing where the sample projects are', (t) => {
  const { dir, status } = dataWithSample(t);
  const before = contents(dir);

  const r = cli(dir, ['sample', '--help']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(contents(dir), before);
  assert.equal(cli(dir, ['sample', '--status']).out, status);
});

test('a second word after sample and a mistyped help are refused, and the sample data stays', (t) => {
  const { dir, status } = dataWithSample(t);
  for (const extra of [['--help', '--remove'], ['--remove', '--help'], ['--halp']]) {
    const r = cli(dir, ['sample', ...extra]);
    assert.equal(r.code, 1, `${extra}: ${r.out}`);
    assert.match(r.err, /^That is not something "sample" can do, so nothing was changed\.\n/);
    assert.equal(r.out, '', `${extra}`);
  }
  assert.equal(cli(dir, ['sample', '--status']).out, status);
});

test('set-password --help is still refused', (t) => {
  const dir = join(tempDir(t), 'data');
  const r = cli(dir, ['set-password', '--help']);
  assert.equal(r.code, 1, r.out);
  assert.equal(r.out, '');
  assert.equal(existsSync(dir), false);
});
