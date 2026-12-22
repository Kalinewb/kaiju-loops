// The README's sample data commands work as written: each is taken from the text and run on an empty data folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const readme = readFileSync(join(root, 'README.md'), 'utf8');

test('the README fills, checks and removes the sample data with commands that work', (t) => {
  const section = readme.match(/^## Sample data\s*$([\s\S]*?)(?=^## )/m);
  assert.ok(section, 'the heading "Sample data" is missing');
  const commands = [...section[1]!.matchAll(/^node (server\/cli\.ts sample.*)$/gm)].map((m) => m[1]!.trim());
  assert.deepEqual(commands, ['server/cli.ts sample', 'server/cli.ts sample --status', 'server/cli.ts sample --remove']);

  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-readme-sample-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const command of commands) {
    const env = { PATH: process.env.PATH ?? '', VIBMNGR_DATA: dir };
    const r = spawnSync(process.execPath, command.split(' '), { cwd: root, env, encoding: 'utf8', timeout: 120_000 });
    assert.equal(r.status, 0, `node ${command}\n${r.stdout}${r.stderr}`);
  }
});
