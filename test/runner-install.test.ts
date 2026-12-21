import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// install/runner-install.sh run with stand-ins for node, git, curl, tar and systemctl: no network, nothing installed on this machine.

const SCRIPT = resolve(import.meta.dirname, '..', 'install', 'runner-install.sh');
const CODE = 'JC-SECRET-4821';
const TOKEN = 'vmr_faketokenvalue';

interface Rig { root: string; home: string; runnerHome: string; units: string; source: string; calls: string; node: string; git: string; systemctl: string }

function script(path: string, body: string) { writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`); chmodSync(path, 0o755); }

function rig(nodeVersion = 'v24.1.0'): Rig {
  const root = mkdtempSync(join(tmpdir(), 'vm-install-'));
  const r: Rig = { root, home: join(root, 'home'), runnerHome: join(root, 'home', 'runner'), units: join(root, 'units'), source: join(root, 'src'), calls: join(root, 'calls.txt'), node: join(root, 'node'), git: join(root, 'git'), systemctl: join(root, 'systemctl') };
  mkdirSync(r.home); mkdirSync(join(r.source, 'runner'), { recursive: true }); mkdirSync(join(r.source, 'shared'));
  writeFileSync(join(r.source, 'runner', 'index.ts'), '// stand-in\n'); writeFileSync(join(r.source, 'package.json'), '{"type":"module"}\n');
  // The stand-in node: --version, and a set VIBMNGR_JOIN_CODE (noted in calls.txt.env) writes a token with loose permissions (the installer must tighten them).
  script(r.node, `echo "node $*" >> "${r.calls}"
if [ "$1" = "--version" ]; then echo ${nodeVersion}; exit 0; fi
home=""; join=0; [ -n "\${VIBMNGR_JOIN_CODE:-}" ] && { join=1; echo "env VIBMNGR_JOIN_CODE=$VIBMNGR_JOIN_CODE" >> "${r.calls}.env"; }
while [ $# -gt 0 ]; do case "$1" in --home) home="$2"; shift;; esac; shift; done
if [ "$join" = 1 ]; then [ -n "\${FAKE_JOIN_FAILS:-}" ] && { echo "The server said no for code ${CODE}" >&2; exit 1; }; mkdir -p "$home"; echo ${TOKEN} > "$home/token"; chmod 644 "$home/token"; fi`);
  script(r.git, 'exit 0');
  script(r.systemctl, `echo "systemctl $*" >> "${r.calls}"`);
  return r;
}

function run(r: Rig, args: string[], env: Record<string, string> = {}) {
  const res = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: r.home, VIBMNGR_ALLOW_ROOT: '1', ...env },
  });
  return { ...res, all: `${res.stdout}${res.stderr}` };
}
const good = (r: Rig, more: string[] = []) => ['--join', CODE, '--server', 'https://vibmngr.example.com', '--home', r.runnerHome, '--node', r.node, '--git', r.git,
  '--systemctl', r.systemctl, '--unit-dir', r.units, '--source', r.source, '--name', 'laptop', ...more];
const calls = (r: Rig) => (existsSync(r.calls) ? readFileSync(r.calls, 'utf8') : '');
const done = (r: Rig) => rmSync(r.root, { recursive: true, force: true });

/** Every file under a folder, as one string: used to prove the code and token are in no file but the token file. */
function allFiles(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) if (e.isFile()) { const p = join(e.parentPath, e.name); out.set(p, readFileSync(p, 'utf8')); }
  return out;
}

test('installs, joins once, keeps the token private and starts a user service', () => {
  const r = rig();
  const res = run(r, good(r));
  assert.equal(res.status, 0, res.all);
  assert.ok(existsSync(join(r.runnerHome, 'app', 'runner', 'index.ts')));
  const token = join(r.runnerHome, 'token');
  assert.equal(statSync(token).mode & 0o777, 0o600);
  const unit = readFileSync(join(r.units, 'vibmngr-runner.service'), 'utf8');
  assert.match(unit, /ExecStart=.*runner\/index\.ts.*--server "https:\/\/vibmngr\.example\.com"/);
  assert.match(calls(r), /systemctl --user enable vibmngr-runner\.service/);
  assert.match(calls(r), /systemctl --user restart vibmngr-runner\.service/);
  assert.match(res.all, /Done\./);
  for (const [path, text] of [...allFiles(r.home), ...allFiles(r.units)]) {
    if (path !== token) assert.ok(!text.includes(TOKEN), `token leaked into ${path}`);
    if (!path.endsWith('calls.txt')) assert.ok(!text.includes(CODE), `join code leaked into ${path}`);
  }
  assert.ok(!res.all.includes(CODE) && !res.all.includes(TOKEN));
  done(r);
});

test('run again: the token is kept, the code is not used and the service restarts', () => {
  const r = rig();
  assert.equal(run(r, good(r)).status, 0);
  const first = readFileSync(join(r.runnerHome, 'token'), 'utf8');
  writeFileSync(r.calls, '');
  const res = run(r, good(r));
  assert.equal(res.status, 0, res.all);
  assert.match(res.all, /joined already/);
  assert.doesNotMatch(calls(r), /--join/);
  assert.match(calls(r), /restart vibmngr-runner/);
  assert.equal(readFileSync(join(r.runnerHome, 'token'), 'utf8'), first);
  assert.equal(statSync(join(r.runnerHome, 'token')).mode & 0o777, 0o600);
  done(r);
});

test('a dry run changes nothing and calls nothing', () => {
  const r = rig();
  const res = run(r, good(r, ['--dry-run']));
  assert.equal(res.status, 0, res.all);
  assert.match(res.all, /Dry run/);
  assert.ok(!existsSync(r.runnerHome));
  assert.ok(!existsSync(r.units));
  assert.doesNotMatch(calls(r), /--join|systemctl/);
  assert.ok(!res.all.includes(CODE));
  done(r);
});

test('a join the server refuses says what to do and never shows the code', () => {
  const r = rig();
  const res = run(r, good(r), { FAKE_JOIN_FAILS: '1' });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /What to do: Make a new line with "Add a machine"/);
  assert.ok(!res.all.includes(CODE), res.all);
  assert.ok(!existsSync(join(r.runnerHome, 'token')));
  assert.ok(!existsSync(join(r.units, 'vibmngr-runner.service')));
  done(r);
});

test('the join code travels in the environment, never in the arguments the process list shows', () => {
  const r = rig();
  const res = run(r, good(r));
  assert.equal(res.status, 0, res.all);
  assert.ok(!calls(r).includes(CODE), 'the stand-in node was started with the code in its arguments');
  assert.doesNotMatch(calls(r), /--join/);
  assert.equal(readFileSync(r.calls + '.env', 'utf8'), `env VIBMNGR_JOIN_CODE=${CODE}\n`);
  // Run again, and as a dry run: the code is not handed over a second time.
  assert.equal(run(r, good(r)).status, 0);
  assert.equal(run(r, good(r, ['--dry-run'])).status, 0);
  assert.equal(readFileSync(r.calls + '.env', 'utf8'), `env VIBMNGR_JOIN_CODE=${CODE}\n`);
  const failed = rig();
  const bad = run(failed, good(failed), { FAKE_JOIN_FAILS: '1' });
  assert.notEqual(bad.status, 0);
  assert.ok(!bad.all.includes(CODE), bad.all);
  assert.ok(!calls(failed).includes(CODE));
  assert.equal(readFileSync(failed.calls + '.env', 'utf8'), `env VIBMNGR_JOIN_CODE=${CODE}\n`);
  done(r); done(failed);
});

test('refuses plain http to a public address, allows it on a private one', () => {
  const r = rig();
  const bad = run(r, good(r, ['--server', 'http://vibmngr.example.com', '--dry-run']));
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /does not use https/);
  for (const host of ['http://192.168.1.20:3000', 'http://localhost:3000', 'http://10.0.0.5', 'http://172.20.1.1', 'http://[::1]:3000']) {
    const ok = run(r, good(r, ['--server', host, '--dry-run']));
    assert.equal(ok.status, 0, `${host}: ${ok.all}`);
  }
  const edge = run(r, good(r, ['--server', 'http://172.32.0.1', '--dry-run']));
  assert.notEqual(edge.status, 0);
  const sneaky = run(r, good(r, ['--server', 'http://10.0.0.1.example.com', '--dry-run']));
  assert.notEqual(sneaky.status, 0);
  done(r);
});

test('forgives input: a bare host gets https, spaces and a trailing slash are dropped, --flag=value works', () => {
  const r = rig();
  const res = run(r, ['--join=' + ` ${CODE} `, '--server=vibmngr.example.com/', '--home=' + r.runnerHome, '--node', r.node, '--git', r.git,
    '--systemctl', r.systemctl, '--unit-dir', r.units, '--source', r.source, '--name', 'laptop']);
  assert.equal(res.status, 0, res.all);
  assert.match(readFileSync(join(r.units, 'vibmngr-runner.service'), 'utf8'), /--server "https:\/\/vibmngr\.example\.com" /);
  assert.match(readFileSync(r.calls + '.env', 'utf8'), /VIBMNGR_JOIN_CODE=JC-SECRET-4821\n/);
  done(r);
});

test('missing or old tools, a missing code or server and unknown options each say what to do', () => {
  const old = rig('v22.4.0');
  const tooOld = run(old, good(old));
  assert.notEqual(tooOld.status, 0);
  assert.match(tooOld.stderr, /too old.*24/);
  assert.match(tooOld.stderr, /What to do:/);
  assert.ok(!existsSync(old.runnerHome));
  done(old);

  const r = rig();
  const noNode = run(r, good(r, ['--node', join(r.root, 'no-such-node')]));
  assert.match(noNode.stderr, /Node is not installed/);
  const noGit = run(r, good(r, ['--git', join(r.root, 'no-such-git')]));
  assert.match(noGit.stderr, /Git is not installed/);
  const noCode = run(r, good(r).filter((a, i, all) => a !== '--join' && all[i - 1] !== '--join'));
  assert.match(noCode.stderr, /no join code/);
  const noServer = run(r, good(r).filter((a, i, all) => a !== '--server' && all[i - 1] !== '--server'));
  assert.match(noServer.stderr, /where VibMngr is/);
  const unknown = run(r, good(r, ['--bogus']));
  assert.match(unknown.stderr, /do not know the option "--bogus"/);
  for (const res of [noNode, noGit, noCode, noServer, unknown]) { assert.notEqual(res.status, 0); assert.match(res.stderr, /What to do:/); assert.ok(!res.all.includes(CODE)); }
  done(r);
});

test('without a service manager it says how to start the runner by hand', () => {
  const r = rig();
  const res = run(r, good(r, ['--systemctl', join(r.root, 'no-such-systemctl')]));
  assert.equal(res.status, 0, res.all);
  assert.match(res.all, /Start it by hand/);
  assert.ok(!res.all.includes(CODE) && !res.all.includes(TOKEN));
  done(r);
});

// The download path, with a stand-in curl that writes a package (or fails) and records how it was called.
function packageTgz(r: Rig, withRunner: boolean): string {
  const dir = join(r.root, 'pkg'); mkdirSync(dir, { recursive: true });
  if (withRunner) { mkdirSync(join(dir, 'runner'), { recursive: true }); mkdirSync(join(dir, 'shared'), { recursive: true }); writeFileSync(join(dir, 'runner', 'index.ts'), '// downloaded\n'); writeFileSync(join(dir, 'package.json'), '{}\n'); }
  else writeFileSync(join(dir, 'README'), 'nothing here\n');
  const tgz = join(r.root, 'package.tgz');
  const t = spawnSync('tar', ['-czf', tgz, '-C', dir, '.'], { encoding: 'utf8' });
  assert.equal(t.status, 0, t.stderr);
  return tgz;
}
function fakeCurl(r: Rig, tgz: string | null): string {
  const path = join(r.root, 'curl');
  script(path, `echo "curl $*" >> "${r.calls}"
${tgz === null ? 'exit 22' : `out=""; while [ $# -gt 0 ]; do [ "$1" = "-o" ] && out="$2"; shift; done; cp "${tgz}" "$out"`}`);
  return path;
}
const downloading = (r: Rig, curl: string, more: string[] = []) => good(r, more).flatMap((a, i, all) => (a === '--source' || all[i - 1] === '--source' ? [] : [a])).concat(['--curl', curl]);

test('downloads the package from the server, unpacks it and installs it', () => {
  const r = rig();
  const res = run(r, downloading(r, fakeCurl(r, packageTgz(r, true))));
  assert.equal(res.status, 0, res.all);
  assert.equal(readFileSync(join(r.runnerHome, 'app', 'runner', 'index.ts'), 'utf8'), '// downloaded\n');
  assert.match(calls(r), /curl .*https:\/\/vibmngr\.example\.com\/runner-package\.tgz/);
  assert.equal(statSync(join(r.runnerHome, 'token')).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(r.runnerHome).filter((f) => f.startsWith('.install')), [], 'the working folder is removed');
  done(r);
});

test('an https server may not send the download on to plain http; plain http is allowed only on a private address', () => {
  const r = rig();
  const curl = fakeCurl(r, packageTgz(r, true));
  assert.equal(run(r, downloading(r, curl)).status, 0);
  assert.match(calls(r), /--proto =https --proto-redir =https/);
  writeFileSync(r.calls, '');
  const home = run(r, downloading(r, curl, ['--server', 'http://192.168.1.20:3000']));
  assert.equal(home.status, 0, home.all);
  assert.match(calls(r), /--proto-redir =http,https/);
  done(r);
});

test('a download that fails says so in plain words and leaves the old copy working', () => {
  const r = rig();
  assert.equal(run(r, good(r)).status, 0);
  const res = run(r, downloading(r, fakeCurl(r, null)));
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /could not download the runner/);
  assert.match(res.stderr, /What to do:/);
  assert.ok(existsSync(join(r.runnerHome, 'app', 'runner', 'index.ts')), 'the old copy is still there');
  assert.ok(!res.all.includes(CODE));
  done(r);
});

test('a package without the runner, or one that is not a package, is refused and nothing is replaced', () => {
  const r = rig();
  assert.equal(run(r, good(r)).status, 0);
  const noRunner = run(r, downloading(r, fakeCurl(r, packageTgz(r, false))));
  assert.notEqual(noRunner.status, 0);
  assert.match(noRunner.stderr, /did not hold the runner/);
  assert.match(noRunner.stderr, /What to do:/);
  assert.equal(readFileSync(join(r.runnerHome, 'app', 'runner', 'index.ts'), 'utf8'), '// stand-in\n', 'the old copy is untouched');
  const junk = join(r.root, 'junk.tgz'); writeFileSync(junk, 'this is not a tarball');
  const bad = run(r, downloading(r, fakeCurl(r, junk)));
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /could not be unpacked/);
  assert.match(bad.stderr, /What to do:/);
  done(r);
});
