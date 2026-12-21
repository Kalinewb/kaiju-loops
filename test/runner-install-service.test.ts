import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// The service file survives odd characters, the runner is kept up after logout, and --help works when piped to bash.
// Same small stand-in rig as test/runner-install.test.ts: no network, nothing installed on this machine.

const SCRIPT = resolve(import.meta.dirname, '..', 'install', 'runner-install.sh');

interface Rig { root: string; home: string; units: string; source: string; calls: string; node: string; git: string; systemctl: string; loginctl: string }

function script(path: string, body: string) { writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`); chmodSync(path, 0o755); }

function rig(loginctlBody?: string): Rig {
  const root = mkdtempSync(join(tmpdir(), 'vm-service-'));
  const r: Rig = { root, home: join(root, 'home'), units: join(root, 'units'), source: join(root, 'src'), calls: join(root, 'calls.txt'),
    node: join(root, 'node'), git: join(root, 'git'), systemctl: join(root, 'systemctl'), loginctl: join(root, 'loginctl') };
  mkdirSync(r.home); mkdirSync(join(r.source, 'runner'), { recursive: true }); mkdirSync(join(r.source, 'shared'));
  writeFileSync(join(r.source, 'runner', 'index.ts'), '// stand-in\n'); writeFileSync(join(r.source, 'package.json'), '{"type":"module"}\n');
  script(r.node, `if [ "$1" = "--version" ]; then echo v24.1.0; exit 0; fi
home=""; join=0; [ -n "\${VIBMNGR_JOIN_CODE:-}" ] && join=1; while [ $# -gt 0 ]; do case "$1" in --home) home="$2"; shift;; esac; shift; done
if [ "$join" = 1 ]; then mkdir -p "$home"; echo vmr_faketoken > "$home/token"; fi`);
  script(r.git, 'exit 0');
  script(r.systemctl, `echo "systemctl $*" >> "${r.calls}"`);
  if (loginctlBody !== undefined) script(r.loginctl, `echo "loginctl $*" >> "${r.calls}"\n${loginctlBody}`);
  return r;
}

function run(r: Rig, args: string[], runnerHome = join(r.home, 'runner')) {
  const res = spawnSync('bash', [SCRIPT, '--join', 'JC-1', '--server', 'https://vibmngr.example.com', '--home', runnerHome, '--node', r.node, '--git', r.git,
    '--systemctl', r.systemctl, '--loginctl', r.loginctl, '--unit-dir', r.units, '--source', r.source, '--name', 'laptop', ...args],
    { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: r.home, USER: 'tester', VIBMNGR_ALLOW_ROOT: '1' } });
  return { ...res, all: `${res.stdout}${res.stderr}` };
}
const calls = (r: Rig) => (existsSync(r.calls) ? readFileSync(r.calls, 'utf8') : '');
const done = (r: Rig) => rmSync(r.root, { recursive: true, force: true });
const reporting = (state: string) => `if [ "$1" = "show-user" ]; then echo ${state}; fi`;

test('a home folder with a dollar sign and a backslash is written doubled in the service file', () => {
  const r = rig(reporting('Linger=yes'));
  const odd = join(r.home, 'we$ird\\dir');
  const res = run(r, [], odd);
  assert.equal(res.status, 0, res.all);
  const unit = readFileSync(join(r.units, 'vibmngr-runner.service'), 'utf8');
  const doubled = odd.replaceAll('\\', '\\\\').replaceAll('$', '$$$$');
  assert.ok(doubled.includes('we$$ird\\\\dir'));
  const exec = unit.split('\n').find((l) => l.startsWith('ExecStart='))!;
  assert.ok(exec.includes(`--home "${doubled}"`), exec);
  assert.ok(exec.includes(`"${doubled}/app/runner/index.ts"`), exec);
  done(r);
});

test('linger is turned on when it is off', () => {
  const r = rig(reporting('Linger=no'));
  const res = run(r, []);
  assert.equal(res.status, 0, res.all);
  assert.match(calls(r), /loginctl show-user tester -p Linger/);
  assert.match(calls(r), /loginctl enable-linger tester/);
  assert.match(res.stdout, /after you log out/);
  done(r);
});

test('linger is left alone when it is already on', () => {
  const r = rig(reporting('Linger=yes'));
  const res = run(r, []);
  assert.equal(res.status, 0, res.all);
  assert.doesNotMatch(calls(r), /enable-linger/);
  done(r);
});

test('a failing loginctl ends well and names the one command to run', () => {
  const r = rig('exit 1');
  const res = run(r, []);
  assert.equal(res.status, 0, res.all);
  assert.match(res.stdout, /will stop when you log out/);
  assert.match(res.stdout, /loginctl enable-linger tester/);
  assert.match(res.stdout, /Done\./);
  done(r);
});

test('a missing loginctl says the same and still ends well', () => {
  const r = rig();
  const res = run(r, []);
  assert.equal(res.status, 0, res.all);
  assert.match(res.stdout, /will stop when you log out.*loginctl enable-linger tester/);
  done(r);
});

test('--help prints the options when the script is piped to bash', () => {
  const res = spawnSync('bash', ['-c', `cat "${SCRIPT}" | bash -s -- --help`], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /--join/);
  assert.match(res.stdout, /--server/);
  assert.match(res.stdout, /--loginctl/);
});
