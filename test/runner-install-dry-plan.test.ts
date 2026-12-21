import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// The dry run's plan names the start and log-out steps only when the real run does them: both are run on the same rig and the key sentence is compared.

const SCRIPT = resolve(import.meta.dirname, '..', 'install', 'runner-install.sh');
const CODE = 'JC-SECRET-4821';

interface Rig { root: string; home: string; runnerHome: string; units: string; source: string; calls: string; node: string; git: string; systemctl: string; loginctl: string }
type Tool = 'present' | 'missing';

function script(path: string, body: string) { writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`); chmodSync(path, 0o755); }

/** systemctl present or not; loginctl absent (undefined) or a body that gets every call noted in calls.txt. */
function rig(systemctl: Tool, loginctlBody?: string): Rig {
  const root = mkdtempSync(join(tmpdir(), 'vm-dryplan-'));
  const r: Rig = { root, home: join(root, 'home'), runnerHome: join(root, 'home', 'runner'), units: join(root, 'units'), source: join(root, 'src'), calls: join(root, 'calls.txt'),
    node: join(root, 'node'), git: join(root, 'git'), systemctl: join(root, 'systemctl'), loginctl: join(root, 'loginctl') };
  mkdirSync(r.home); mkdirSync(join(r.source, 'runner'), { recursive: true }); mkdirSync(join(r.source, 'shared'));
  writeFileSync(join(r.source, 'runner', 'index.ts'), '// stand-in\n'); writeFileSync(join(r.source, 'package.json'), '{"type":"module"}\n');
  script(r.node, `echo "node $*" >> "${r.calls}"
if [ "$1" = "--version" ]; then echo v24.1.0; exit 0; fi
home=""; join=0; [ -n "\${VIBMNGR_JOIN_CODE:-}" ] && join=1; while [ $# -gt 0 ]; do case "$1" in --home) home="$2"; shift;; esac; shift; done
if [ "$join" = 1 ]; then mkdir -p "$home"; echo vmr_faketoken > "$home/token"; fi`);
  script(r.git, 'exit 0');
  if (systemctl === 'present') script(r.systemctl, `echo "systemctl $*" >> "${r.calls}"`);
  if (loginctlBody !== undefined) script(r.loginctl, `echo "loginctl $*" >> "${r.calls}"\n${loginctlBody}`);
  return r;
}

function run(r: Rig, extra: string[]) {
  const res = spawnSync('bash', [SCRIPT, '--join', CODE, '--server', 'https://vibmngr.example.com', '--home', r.runnerHome, '--node', r.node, '--git', r.git,
    '--systemctl', r.systemctl, '--loginctl', r.loginctl, '--unit-dir', r.units, '--source', r.source, '--name', 'laptop', ...extra],
    { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: r.home, USER: 'tester', VIBMNGR_ALLOW_ROOT: '1' } });
  return { ...res, all: `${res.stdout}${res.stderr}` };
}
const calls = (r: Rig) => (existsSync(r.calls) ? readFileSync(r.calls, 'utf8') : '');
const done = (r: Rig) => rmSync(r.root, { recursive: true, force: true });
const reporting = (state: string) => `if [ "$1" = "show-user" ]; then echo ${state}; fi`;
const files = (dir: string) => (existsSync(dir) ? readdirSync(dir, { recursive: true }) : []);

const CHANGING = /daemon-reload|enable|restart|start|--join/;

/** The dry run first (it must change nothing and call nothing that changes), then the real run on the same rig. */
function both(r: Rig) {
  const dry = run(r, ['--dry-run']);
  assert.equal(dry.status, 0, dry.all);
  assert.ok(!existsSync(r.runnerHome), 'a dry run made the runner folder');
  assert.ok(!existsSync(r.units), 'a dry run made the service folder');
  assert.deepEqual(files(r.home), []);
  const made = calls(r).split('\n').filter((l) => !l.startsWith('node --version'));
  for (const l of made) assert.ok(!CHANGING.test(l) && !/enable-linger/.test(l), `a dry run called: ${l}`);
  assert.ok(!dry.all.includes(CODE), 'the join code was shown in the plan');
  writeFileSync(r.calls, '');
  const real = run(r, []);
  assert.equal(real.status, 0, real.all);
  assert.ok(!real.all.includes(CODE));
  return { dry: dry.stdout, real: real.stdout, calls: calls(r) };
}

test('no service manager: the plan writes the service but does not start it, and shows the by-hand line the real run prints', () => {
  const r = rig('missing');
  const { dry, real } = both(r);
  const key = 'This machine has no service manager I know, so the runner is not started.';
  assert.ok(real.includes(key) && dry.includes(key), dry);
  assert.doesNotMatch(dry, /then start it/);
  assert.doesNotMatch(dry, /after you log out/);
  assert.doesNotMatch(real, /after you log out/);
  const byHand = real.split('\n').find((l) => l.startsWith('Start it by hand with:'))!;
  assert.ok(byHand);
  assert.ok(dry.split('\n').some((l) => l.trim() === byHand), dry);
  done(r);
});

test('service manager and linger already on: the plan starts it and says the runner keeps running after logout', () => {
  const r = rig('present', reporting('Linger=yes'));
  const { dry, real, calls: c } = both(r);
  assert.match(dry, /Write the service: .*vibmngr-runner\.service, then start it\./);
  assert.match(c, /restart vibmngr-runner/);
  const key = 'The runner keeps running after you log out.';
  assert.ok(real.includes(key) && dry.includes(key), dry);
  assert.doesNotMatch(dry, /no service manager/);
  done(r);
});

test('service manager and linger off: the plan says it will turn it on, as the real run does', () => {
  const r = rig('present', reporting('Linger=no'));
  const { dry, real, calls: c } = both(r);
  assert.match(dry, /then start it\./);
  assert.match(c, /loginctl enable-linger tester/);
  const key = 'keeping the runner running after you log out';
  assert.ok(real.includes(`I turned on ${key}.`), real);
  assert.ok(dry.includes(`Turn on ${key}`), dry);
  assert.doesNotMatch(dry, /will stop when you log out/);
  done(r);
});

test('loginctl refusing: the plan says the runner stops at logout and gives the same manual line', () => {
  const r = rig('present', 'exit 1');
  const { dry, real } = both(r);
  const key = 'The runner will stop when you log out. To keep it running, run this once: loginctl enable-linger tester';
  assert.ok(real.includes(key) && dry.includes(key), dry);
  assert.match(dry, /then start it\./);
  done(r);
});

test('loginctl missing: the plan says the same and gives the manual line', () => {
  const r = rig('present');
  const { dry, real } = both(r);
  const key = 'The runner will stop when you log out. To keep it running, run this once: loginctl enable-linger tester';
  assert.ok(real.includes(key) && dry.includes(key), dry);
  assert.ok(!existsSync(r.loginctl));
  done(r);
});

test('the dry run only reads from loginctl: show-user is the one call it makes', () => {
  const r = rig('present', reporting('Linger=no'));
  assert.equal(run(r, ['--dry-run']).status, 0);
  const lines = calls(r).split('\n').filter((l) => l.startsWith('loginctl'));
  assert.deepEqual(lines, ['loginctl show-user tester -p Linger']);
  assert.doesNotMatch(calls(r), /^systemctl/m);
  done(r);
});
