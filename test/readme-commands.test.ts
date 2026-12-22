// The README's commands stay real: every script, file and path it shows exists, and it never holds a secret.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const readme = readFileSync(join(root, 'README.md'), 'utf8');
const scripts = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;

test('every npm command in the README names a script in package.json', () => {
  const found = [...readme.matchAll(/\bnpm run ([\w:-]+)/g)].map((m) => m[1]!);
  assert.ok(found.length > 0);
  for (const name of found) assert.ok(name in scripts, `npm run ${name}: no such script`);
  for (const bare of ['start', 'test']) {
    if (/\bnpm (start|test)\b/.test(readme)) assert.ok(bare in scripts, `npm ${bare}: no such script`);
  }
});

test('every node command in the README names a file that exists', () => {
  for (const m of readme.matchAll(/\bnode (?:--[\w-]+(?:=\S+)? )*([\w./-]+\.(?:ts|js|mjs))/g)) {
    assert.ok(existsSync(join(root, m[1]!)), `node ${m[1]}: no such file`);
  }
});

test('every repository path in backticks exists', () => {
  const paths = [...readme.matchAll(/`((?:install|server|runner|shared)\/[^`\s]*)`/g)].map((m) => m[1]!);
  assert.ok(paths.length > 0);
  for (const p of paths) assert.ok(existsSync(join(root, p)), `${p}: no such path`);
});

test('the README has an "Add a machine" section that names the script and the Loops tab', () => {
  const m = readme.match(/^#{2,3} Add a machine\s*$([\s\S]*?)(?=^## )/m);
  assert.ok(m, 'the heading "Add a machine" is missing');
  assert.match(m[1]!, /install-runner\.sh/);
  assert.match(m[1]!, /Loops tab/);
  assert.match(m[1]!, /"Add a machine"/);
});

test('the README holds no join code, token or password', () => {
  assert.doesNotMatch(readme, /vmr_[A-Za-z0-9_-]+/);
  assert.doesNotMatch(readme, /--join\s+(?!CODE\b)[^\s`]+/);
  assert.doesNotMatch(readme, /password\s*[:=]\s*\S+/i);
});
