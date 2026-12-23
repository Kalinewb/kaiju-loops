// Maven's master password, Terraform's settings, the sign-ins of deploy tools and what web browsers keep are hidden too.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Access } from '../runner/adapters/types.ts';
import { createSandboxSpawner, sandboxStatus } from '../runner/sandbox.ts';
import { PLANTED, argsFor, ended, fakeHome, has, plant, standIn } from './helpers/sandbox-secrets.ts';

const FOLDERS = [
  '.config/rclone', '.config/doctl', '.config/netlify', '.local/share/com.vercel.cli', '.mozilla', '.config/google-chrome',
  '.config/chromium', '.config/BraveSoftware',
];
/** Each file with the stand-in that covers it, or null when it is covered with nothing. */
const FILES: [string, string | null][] = [
  ['.m2/settings-security.xml', 'maven-settings-security.xml'],
  ['.terraformrc', null],
  ['.config/containers/auth.json', 'empty.json'],
  ['.fly/config.yml', null],
  ['.railway/config.json', 'empty.json'],
  ['.cache/huggingface/token', null],
  ['.cache/huggingface/stored_tokens', null],
  ['.local/share/opencode/auth.json', 'empty.json'],
];
const NAMES = FILES.map(([name]) => name);

const access: Access = { mode: 'read', writable: [], tools: [], network: false };
const scripted = { skip: process.platform === 'win32' && 'the stand-in for bwrap is a script run as a program' };

test('each new folder is emptied and each new file is covered', scripted, async (t) => {
  const home = await fakeHome(t, FOLDERS, NAMES);
  const args = await argsFor(t, access, { home });
  for (const name of FOLDERS) assert.ok(has(args, ['--tmpfs', join(home, name)]), name);
  for (const [name, file] of FILES) assert.ok(has(args, ['--ro-bind', file ? standIn(file) : '/dev/null', join(home, name)]), name);
  assert.ok(!args.join(' ').includes(PLANTED));
});

test('the program and the downloads beside a hidden file are left alone', scripted, async (t) => {
  const home = await fakeHome(t, [], NAMES);
  await plant(join(home, '.fly/bin/flyctl'));
  await plant(join(home, '.cache/huggingface/hub/model'));
  const args = await argsFor(t, access, { home });
  for (const name of ['.fly', '.fly/bin', '.fly/bin/flyctl', '.cache', '.cache/huggingface', '.cache/huggingface/hub', '.cache/huggingface/hub/model']) {
    assert.ok(!args.includes(join(home, name)), name);
  }
});

test('a new name that does not exist adds no argument', scripted, async (t) => {
  const args = await argsFor(t, access, { home: await fakeHome(t, [], []), hidden: [] });
  for (const name of [...FOLDERS, ...NAMES]) assert.ok(!args.some((word) => word.endsWith(`/${name}`)), name);
  assert.ok(!args.includes(standIn('maven-settings-security.xml')));
});

test('the Maven security stand-in is one empty element, with no password', () => {
  // The whole file is matched: a declaration and one self-closed element leave no room for text or a broken tag.
  assert.match(readFileSync(standIn('maven-settings-security.xml'), 'utf8'), /^<\?xml version="1\.0" encoding="UTF-8"\?>\s*<settingsSecurity\s*\/>\s*$/);
});

const here = sandboxStatus();

test('inside a real sandbox the planted value cannot be read from any new place', { skip: !here.sandboxed && `bwrap cannot start a sandbox here: ${here.tech}` }, async (t) => {
  const home = await fakeHome(t, FOLDERS, NAMES);
  const open = join(home, 'notes');
  await plant(open);
  // The made-up home is under /tmp, which the sandbox replaces, so the folder holding it is given.
  const spawner = createSandboxSpawner(access, { home, extraReadonly: [dirname(home)] });
  const script = `
    const fs = require('node:fs');
    const [planted, ...paths] = JSON.parse(process.argv[1]);
    console.log(JSON.stringify(paths.map((path) => { try { return fs.readFileSync(path, 'utf8').includes(planted); } catch { return false; } })));`;
  const secrets = [...FOLDERS.map((name) => join(home, name, 'key')), ...NAMES.map((name) => join(home, name))];
  const result = await ended(spawner(process.execPath, ['-e', script, JSON.stringify([PLANTED, open, ...secrets])], { stdio: 'pipe' }));
  assert.equal(result.code, 0, result.err);
  // The first file is not a secret: it shows that the probe can read at all.
  assert.deepEqual(JSON.parse(result.out), [true, ...secrets.map(() => false)]);
});
