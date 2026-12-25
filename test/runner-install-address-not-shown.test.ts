// The installer never repeats an address that holds an "@", stops when it cannot be read, and refuses "http:" without
// its two slashes. Stand-ins for node, git, curl and systemctl: nothing touches this machine.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve(import.meta.dirname, '..', 'install', 'runner-install.sh');
const USER = 'zorbuser';
const PASS = 'qx7secret';
const REST = 'wordmk9';
const CODE = 'JC-SECRET-4821';
const SECRETS = new RegExp(`${USER}|${PASS}|${REST}|${CODE}`, 'i');
const LATER = 'https://vibmngr.example.com/team@home';
const SLASHES = 'Could not finish: The address of VibMngr needs two slashes after "http:" or "https:".\n'
  + 'What to do: Copy the address you open VibMngr at from your browser, and run this again.\n';

function rig(t: TestContext, { systemctl = true, joinSays = '' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'vm-not-shown-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const r = { root, home: join(root, 'home'), runnerHome: join(root, 'home', 'runner'), units: join(root, 'units'), unit: join(root, 'units', 'vibmngr-runner.service'), source: join(root, 'src'), calls: join(root, 'calls.txt'), systemctl: join(root, systemctl ? 'systemctl' : 'no-systemctl') };
  mkdirSync(r.home); mkdirSync(join(r.source, 'runner'), { recursive: true }); mkdirSync(join(r.source, 'shared'));
  writeFileSync(join(r.source, 'runner', 'index.ts'), '// stand-in\n'); writeFileSync(join(r.source, 'package.json'), '{}\n');
  writeFileSync(join(root, 'join-says'), joinSays);
  const script = (name: string, body: string) => { const path = join(root, name); writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`); chmodSync(path, 0o755); };
  script('node', `echo "node $*" >> "${r.calls}"
if [ "$1" = "--version" ]; then echo v24.1.0; exit 0; fi
[ -s "${root}/join-says" ] && { cat "${root}/join-says"; exit 1; }
while [ $# -gt 0 ]; do [ "$1" = "--home" ] && { mkdir -p "$2"; echo vmr_made_up > "$2/token"; }; shift; done`);
  script('curl', `echo "curl $*" >> "${r.calls}"; exit 22`);
  script('git', 'exit 0');
  script('systemctl', 'exit 0');
  return r;
}

function install(r: ReturnType<typeof rig>, args: string[], env: Record<string, string> = {}) {
  const res = spawnSync('bash', [SCRIPT, '--join', CODE, '--home', r.runnerHome, '--node', join(r.root, 'node'), '--git', join(r.root, 'git'), '--curl', join(r.root, 'curl'),
    '--systemctl', r.systemctl, '--loginctl', join(r.root, 'no-loginctl'), '--unit-dir', r.units, '--name', 'laptop', ...args],
    { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: r.home, VIBMNGR_ALLOW_ROOT: '1', ...env } });
  return { status: res.status, all: `${res.stdout}${res.stderr}` };
}

function assertStopped(r: ReturnType<typeof rig>, res: ReturnType<typeof install>) {
  assert.equal(res.status, 1, res.all);
  assert.match(res.all, /What to do:/);
  assert.doesNotMatch(res.all, SECRETS);
  assert.ok(!existsSync(r.calls), 'neither node nor curl was called');
  assert.ok(!existsSync(r.units), 'no service file was written');
}

test('a password with a "/" in it stops the installer before anything is shown, called or written', (t) => {
  const signed = `${USER}:${PASS}/${REST}@vibmngr.example.com`;
  const cases: { args: string[]; env?: Record<string, string> }[] = [
    { args: ['--server', `https://${signed}`] },
    { args: [`--server=http://${signed}`] },
    { args: [], env: { VIBMNGR_SERVER: `https://${signed}` } },
    { args: ['--server', signed] },
    { args: ['--server', `https://${signed}`, '--dry-run'] },
    { args: ['--server', `https://[::1]:${PASS}/${REST}@vibmngr.example.com`] },
  ];
  for (const { args, env } of cases) {
    const r = rig(t);
    const res = install(r, args, env);
    assertStopped(r, res);
    assert.match(res.all, /^Could not finish: The address of VibMngr has a sign-in in it /);
    assert.ok(!existsSync(r.runnerHome), 'nothing was written');
  }
  const joined = rig(t);
  mkdirSync(joined.runnerHome, { recursive: true });
  writeFileSync(join(joined.runnerHome, 'token'), 'vmr_made_up\n');
  assertStopped(joined, install(joined, ['--server', `https://${signed}`]));
  assert.deepEqual(readdirSync(joined.runnerHome), ['token']);
});

test('"http:" without two slashes says so and repeats nothing of the address', (t) => {
  for (const address of [`http:/${USER}:${PASS}@host`, 'https:/host', 'HTTP:/host', `http:${USER}:${PASS}@host`]) {
    for (const extra of [[], ['--dry-run']]) {
      const r = rig(t);
      const res = install(r, ['--server', address, ...extra]);
      assertStopped(r, res);
      assert.equal(res.all, SLASHES, address);
      assert.ok(!existsSync(r.runnerHome), 'nothing was written');
    }
  }
});

test('an "@" later in the address: it is used, and no line of the run or the dry run repeats it', (t) => {
  for (const systemctl of [true, false]) {
    for (const extra of [['--dry-run'], []]) {
      const r = rig(t, { systemctl });
      const res = install(r, ['--server', LATER, '--source', r.source, ...extra]);
      assert.equal(res.status, 0, res.all);
      assert.doesNotMatch(res.all, /team@home|vibmngr\.example\.com/);
      assert.match(res.all, /Join(ed)? the address you gave /);
      if (!systemctl) assert.match(res.all, /Start it by hand with: .* --server ADDRESS --home .*\n *Put the address you gave in place of ADDRESS\.\n/);
      if (!extra.length) assert.ok(readFileSync(r.unit, 'utf8').includes(`--server "${LATER}"`), 'the service file holds the real address');
    }
  }
});

test('a refused join and a failed download say "the address you gave"', (t) => {
  const detail = `no answer from ${LATER}/api, from https://home or from HTTPS://VIBMNGR.example.com/team@home.`;
  const refused = rig(t, { joinSays: detail });
  const join_ = install(refused, ['--server', LATER, '--source', refused.source]);
  assert.equal(join_.status, 1, join_.all);
  assert.match(join_.all, /can reach the address you gave\.\nTechnical detail: no answer from the address you gave\/api, from the address you gave or from the address you gave\n/);
  assert.doesNotMatch(join_.all, /@|https:\/\/home/);

  const download = rig(t);
  const res = install(download, ['--server', LATER]);
  assert.equal(res.status, 1, res.all);
  assert.match(res.all, /I could not download the runner from the address you gave\./);
  assert.doesNotMatch(res.all, /team@home/);
  assert.ok(readFileSync(download.calls, 'utf8').includes(`${LATER}/runner-package.tgz`), 'the download used the real address');
  const dry = install(rig(t), ['--server', LATER, '--dry-run']);
  assert.match(dry.all, /Download the runner from: the address you gave\/runner-package\.tgz/);
});

test('other refusals and a mistyped option do not repeat an address with an "@"', (t) => {
  for (const [args, said] of [
    [['--server', 'http://vibmngr.example.com/team@home'], /^Could not finish: the address you gave is a public address /],
    [['--server', 'ftp://vibmngr.example.com/team@home'], /^Could not finish: The address you gave does not start with /],
    [[`--sever=https://${USER}:${PASS}@host`], /^Could not finish: I do not know the option that holds the address you gave\./],
  ] as const) {
    const res = install(rig(t), [...args]);
    assert.equal(res.status, 1, res.all);
    assert.match(res.all, said);
    assert.doesNotMatch(res.all, /team@home|zorbuser|qx7secret/);
  }
});

test('addresses without an "@" are accepted and shown as before', (t) => {
  for (const address of ['http://[::1]:3000', 'http://192.168.1.20:3000']) {
    const r = rig(t, { systemctl: false });
    const res = install(r, ['--server', address, '--source', r.source]);
    assert.equal(res.status, 0, res.all);
    assert.ok(res.all.includes(`Joined ${address} as "laptop".`), res.all);
    assert.ok(res.all.includes('--server '), res.all);
    assert.doesNotMatch(res.all, /ADDRESS|the address you gave/);
  }
});
