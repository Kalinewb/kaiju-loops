// The signed-in sessions of more browsers, also as snap or flatpak, and the sign-in files a variable has moved are hidden.
import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import type { Access } from '../runner/adapters/types.ts';
import { createSandboxSpawner, movedSecrets, sandboxStatus } from '../runner/sandbox.ts';
import type { SandboxOptions } from '../runner/sandbox.ts';
import { PLANTED, argsFor, ended, fakeHome, folder, has, plant, standIn } from './helpers/sandbox-secrets.ts';

const FLATPAKS = [
  'org.mozilla.firefox', 'org.chromium.Chromium', 'com.google.Chrome', 'com.brave.Browser', 'com.microsoft.Edge',
  'com.vivaldi.Vivaldi', 'com.opera.Opera', 'io.gitlab.librewolf-community',
];
const FOLDERS = [
  '.config/microsoft-edge', '.config/microsoft-edge-beta', '.config/microsoft-edge-dev', '.config/google-chrome-beta',
  '.config/google-chrome-unstable', '.config/vivaldi', '.config/opera', '.config/mozilla', '.librewolf',
  'snap/firefox/common/.mozilla', 'snap/chromium/common/chromium', ...FLATPAKS.map((app) => `.var/app/${app}`),
];

/**
 * Variable, the value under the made-up folder, the files it moves (from that folder), each with its usual place under
 * the home folder, whether the usual place is a folder, and the stand-in that covers both.
 */
type Moved = [variable: string, value: string, files: [moved: string, usual: string][], usualFolder: boolean, file?: string];
const MOVED: Moved[] = [
  ['XDG_CACHE_HOME', '', [['huggingface/token', '.cache/huggingface/token'], ['huggingface/stored_tokens', '.cache/huggingface/stored_tokens']], false],
  ['HF_HOME', '', [['token', '.cache/huggingface/token'], ['stored_tokens', '.cache/huggingface/stored_tokens']], false],
  ['RCLONE_CONFIG', 'rclone.conf', [['rclone.conf', '.config/rclone']], true],
  ['REGISTRY_AUTH_FILE', 'auth.json', [['auth.json', '.config/containers/auth.json']], false, 'empty.json'],
  ['HF_TOKEN_PATH', 'my-token', [['my-token', '.cache/huggingface/token'], ['stored_tokens', '.cache/huggingface/stored_tokens']], false],
];

const access: Access = { mode: 'read', writable: [], tools: [], network: false };
const scripted = { skip: process.platform === 'win32' && 'the stand-in for bwrap is a script run as a program' };
const covered = (path: string, file?: string): string[] => ['--ro-bind', file ? standIn(file) : '/dev/null', path];
const withEnv = (home: string, env: NodeJS.ProcessEnv): SandboxOptions => ({ home, moved: movedSecrets(env, home) });

test('each browser folder is emptied', scripted, async (t) => {
  const home = await fakeHome(t, FOLDERS, []);
  const args = await argsFor(t, access, { home, moved: [] });
  for (const name of FOLDERS) assert.ok(has(args, ['--tmpfs', join(home, name)]), name);
  assert.ok(!args.join(' ').includes(PLANTED));
});

test('a browser folder that does not exist adds no argument', scripted, async (t) => {
  const args = await argsFor(t, access, { home: await fakeHome(t, [], []), hidden: [], moved: [] });
  for (const name of FOLDERS) assert.ok(!args.some((word) => word.endsWith(`/${name}`)), name);
});

test('other apps and the downloaded models beside them stay visible', scripted, async (t) => {
  const beside = ['.var/app/org.example.Notes/data', 'snap/example/common/data', 'snap/firefox/common/downloads', '.cache/huggingface/hub/model'];
  const home = await fakeHome(t, FOLDERS, [...beside, '.cache/huggingface/token']);
  const args = await argsFor(t, access, { home, moved: [] });
  for (const name of beside) {
    for (let path = name; path !== '.'; path = dirname(path)) {
      // The folders above a hidden one are not hidden themselves either.
      assert.ok(!args.includes(join(home, path)), path);
    }
  }
});

test("each variable's place is hidden, and the usual place too", scripted, async (t) => {
  for (const [variable, value, files, usualFolder, file] of MOVED) {
    const base = await folder(t);
    const home = join(base, 'home');
    const moved = join(base, 'moved');
    for (const [name, usual] of files) {
      await plant(join(moved, name));
      await plant(join(home, usual, usualFolder ? 'key' : ''));
    }
    const args = await argsFor(t, access, withEnv(home, { [variable]: join(moved, value) }));
    for (const [name, usual] of files) {
      assert.ok(has(args, covered(join(moved, name), file)), `${variable} ${name}`);
      const at = join(home, usual);
      assert.ok(has(args, usualFolder ? ['--tmpfs', at] : covered(at, file)), `${variable} usual ${usual}`);
    }
  }
});

test('the token file and stored_tokens beside it are covered, and nothing else in that folder', scripted, async (t) => {
  const base = await folder(t);
  const place = join(base, 'place');
  for (const name of ['my-token', 'stored_tokens', 'notes']) await plant(join(place, name));
  const args = await argsFor(t, access, withEnv(join(base, 'home'), { HF_TOKEN_PATH: join(place, 'my-token') }));
  assert.ok(has(args, covered(join(place, 'my-token'))));
  assert.ok(has(args, covered(join(place, 'stored_tokens'))));
  assert.ok(!args.includes(place) && !args.includes(join(place, 'notes')));
});

test('an empty, relative or too wide cache folder adds nothing', scripted, async (t) => {
  const base = await folder(t);
  const home = join(base, 'home');
  await plant(join(home, '.cache/huggingface/token'));
  const usual = await argsFor(t, access, { home, moved: [] });
  for (const variable of ['XDG_CACHE_HOME', 'HF_HOME']) {
    for (const value of ['', 'relative/place', '/', home, base]) {
      assert.deepEqual(await argsFor(t, access, withEnv(home, { [variable]: value })), usual, `${variable} ${value}`);
    }
  }
});

const here = sandboxStatus();

test('inside a real sandbox the planted value cannot be read from any new place', { skip: !here.sandboxed && `bwrap cannot start a sandbox here: ${here.tech}` }, async (t) => {
  const home = await fakeHome(t, FOLDERS, []);
  const base = dirname(home);
  const env: NodeJS.ProcessEnv = {};
  const secrets = FOLDERS.map((name) => join(home, name, 'key'));
  for (const [variable, value, files] of MOVED) {
    const moved = join(base, variable);
    env[variable] = join(moved, value);
    for (const [name] of files) {
      await plant(join(moved, name));
      secrets.push(join(moved, name));
    }
  }
  const open = join(home, 'notes');
  await plant(open);
  // The made-up home is under /tmp, which the sandbox replaces, so the folder holding it is given.
  const spawner = createSandboxSpawner(access, { ...withEnv(home, env), extraReadonly: [base] });
  const script = `
    const fs = require('node:fs');
    const [planted, ...paths] = JSON.parse(process.argv[1]);
    console.log(JSON.stringify(paths.map((path) => { try { return fs.readFileSync(path, 'utf8').includes(planted); } catch { return false; } })));`;
  const result = await ended(spawner(process.execPath, ['-e', script, JSON.stringify([PLANTED, open, ...secrets])], { stdio: 'pipe' }));
  assert.equal(result.code, 0, result.err);
  // The first file is not a secret: it shows that the probe can read at all.
  assert.deepEqual(JSON.parse(result.out), [true, ...secrets.map(() => false)]);
});
