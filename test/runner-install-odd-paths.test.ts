import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Paths the service file cannot hold (a percent sign, a quote) are refused before anything is written.
// Own small stand-in rig: no network, nothing installed on this machine.

const SCRIPT = resolve(import.meta.dirname, '..', 'install', 'runner-install.sh');

function script(path: string, body: string) { writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`); chmodSync(path, 0o755); }

function rig(nodeDir = 'bin', sourceDir = 'src') {
  const root = mkdtempSync(join(tmpdir(), 'vm-odd-'));
  const home = join(root, 'home'), units = join(root, 'units'), source = join(root, sourceDir);
  mkdirSync(home); mkdirSync(join(root, nodeDir), { recursive: true });
  mkdirSync(join(source, 'runner'), { recursive: true }); mkdirSync(join(source, 'shared'));
  writeFileSync(join(source, 'runner', 'index.ts'), '// stand-in\n'); writeFileSync(join(source, 'package.json'), '{"type":"module"}\n');
  const node = join(root, nodeDir, 'node'), git = join(root, 'git'), systemctl = join(root, 'systemctl'), loginctl = join(root, 'loginctl');
  script(node, `if [ "$1" = "--version" ]; then echo v24.1.0; exit 0; fi
home=""; join=0; [ -n "\${VIBMNGR_JOIN_CODE:-}" ] && join=1; while [ $# -gt 0 ]; do case "$1" in --home) home="$2"; shift;; esac; shift; done
if [ "$join" = 1 ]; then mkdir -p "$home"; echo vmr_faketoken > "$home/token"; fi`);
  script(git, 'exit 0'); script(systemctl, 'exit 0'); script(loginctl, 'if [ "$1" = "show-user" ]; then echo Linger=yes; fi');
  const run = (extra: string[] = []) => {
    const res = spawnSync('bash', [SCRIPT, '--join', 'JC-1', '--server', 'https://vibmngr.example.com', '--home', join(home, 'runner'), '--node', node,
      '--git', git, '--systemctl', systemctl, '--loginctl', loginctl, '--unit-dir', units, '--source', source, '--name', 'laptop', ...extra],
      { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: home, USER: 'tester', VIBMNGR_ALLOW_ROOT: '1' } });
    return { ...res, all: `${res.stdout}${res.stderr}` };
  };
  return { root, home, units, run, done: () => rmSync(root, { recursive: true, force: true }) };
}

function assertRefused(r: ReturnType<typeof rig>, res: { status: number | null; all: string }) {
  assert.equal(res.status, 1, res.all);
  assert.match(res.all, /Could not finish: .*cannot put in a service file/);
  assert.match(res.all, /What to do: /);
  assert.equal(existsSync(join(r.units, 'vibmngr-runner.service')), false);
  assert.equal(existsSync(r.units), false);
  assert.equal(existsSync(join(r.home, 'runner')), false, 'nothing was installed');
}

for (const [label, dir] of [['a percent sign', 'b%in'], ['a quote', 'b"in']] as const) {
  test(`a node path with ${label} is refused and no service file is written`, () => {
    const r = rig(dir);
    assertRefused(r, r.run());
    r.done();
  });
}

test('a source folder with a percent sign is refused and nothing is changed', () => {
  const r = rig('bin', 's%rc');
  assertRefused(r, r.run());
  r.done();
});

test('an ordinary path still installs', () => {
  const r = rig();
  const res = r.run();
  assert.equal(res.status, 0, res.all);
  assert.ok(existsSync(join(r.units, 'vibmngr-runner.service')));
  r.done();
});

test('the dry run names staying up after logout and creates nothing', () => {
  const r = rig();
  const res = r.run(['--dry-run']);
  assert.equal(res.status, 0, res.all);
  assert.match(res.stdout, /after you log out/);
  assert.equal(existsSync(r.units), false);
  assert.deepEqual(readdirSync(r.home), []);
  r.done();
});
