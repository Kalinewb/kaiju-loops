import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Run without a folder (the update line on the Loops page), the installer updates the runner that is already here,
// found through its service file. Stand-ins for node, git, systemctl and loginctl: no network, nothing installed on this machine.

const SCRIPT = resolve(import.meta.dirname, '..', 'install', 'runner-install.sh');
const CODE = 'JC-SECRET-4821';
const TOKEN = 'vmr_faketokenvalue';

interface Rig { root: string; home: string; units: string; unit: string; source: string; calls: string; node: string; git: string; systemctl: string; loginctl: string; fallback: string }

function script(path: string, body: string) { writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`); chmodSync(path, 0o755); }

function rig(): Rig {
  const root = mkdtempSync(join(tmpdir(), 'vm-existing-'));
  const home = join(root, 'home'), units = join(root, 'units');
  const r: Rig = { root, home, units, unit: join(units, 'vibmngr-runner.service'), source: join(root, 'src'), calls: join(root, 'calls.txt'),
    node: join(root, 'node'), git: join(root, 'git'), systemctl: join(root, 'systemctl'), loginctl: join(root, 'loginctl'),
    fallback: join(home, '.local', 'share', 'vibmngr-runner') };
  mkdirSync(home); mkdirSync(join(r.source, 'runner'), { recursive: true }); mkdirSync(join(r.source, 'shared'));
  writeFileSync(join(r.source, 'runner', 'index.ts'), '// old\n'); writeFileSync(join(r.source, 'package.json'), '{"type":"module"}\n');
  script(r.node, `if [ "$1" = "--version" ]; then echo v24.1.0; exit 0; fi
home=""; join=0; [ -n "\${VIBMNGR_JOIN_CODE:-}" ] && { join=1; echo join >> "${r.calls}"; }
while [ $# -gt 0 ]; do case "$1" in --home) home="$2"; shift;; esac; shift; done
if [ "$join" = 1 ]; then mkdir -p "$home"; echo ${TOKEN} > "$home/token"; fi`);
  script(r.git, 'exit 0'); script(r.systemctl, 'exit 0');
  script(r.loginctl, 'if [ "$1" = "show-user" ]; then echo Linger=yes; fi');
  return r;
}

/** The installer as the update line runs it: no --home and no --name unless given in `more`. */
function run(r: Rig, more: string[] = [], env: Record<string, string> = {}) {
  const res = spawnSync('bash', [SCRIPT, '--join', CODE, '--server', 'https://vibmngr.example.com', '--node', r.node, '--git', r.git,
    '--systemctl', r.systemctl, '--loginctl', r.loginctl, '--unit-dir', r.units, '--source', r.source, ...more],
    { encoding: 'utf8', cwd: r.root, env: { PATH: process.env.PATH ?? '', HOME: r.home, USER: 'tester', VIBMNGR_ALLOW_ROOT: '1', ...env } });
  const all = `${res.stdout}${res.stderr}`;
  assert.ok(!all.includes(CODE) && !all.includes(TOKEN), 'the code and the token are never printed');
  return { ...res, all };
}
function install(r: Rig, more: string[] = []) {
  const res = run(r, more);
  assert.equal(res.status, 0, res.all);
  return res;
}
const newerCode = (r: Rig) => writeFileSync(join(r.source, 'runner', 'index.ts'), '// new\n');
const read = (path: string) => readFileSync(path, 'utf8');
const app = (folder: string) => read(join(folder, 'app', 'runner', 'index.ts'));
const joins = (r: Rig) => (existsSync(r.calls) ? read(r.calls) : '').split('\n').filter((l) => l === 'join').length;
const found = (folder: string) => `Found the runner that is already on this computer, in ${folder}. This updates it.`;
const done = (r: Rig) => rmSync(r.root, { recursive: true, force: true });
const everything = (dir: string) => readdirSync(dir, { withFileTypes: true, recursive: true })
  .map((e) => { const p = join(e.parentPath, e.name); return e.isFile() ? `${p}\n${read(p)}` : p; }).sort();

for (const [label, folder, name] of [
  ['another folder under another name', 'elsewhere', 'laptop'],
  ['a folder and a name with a dollar sign, a backslash and a space', 'we$ird\\dir with $$HOME\\\\space', 'my $1 lap\\top & co'],
] as const) {
  test(`a run without a folder and a name updates the install in ${label}`, () => {
    const r = rig();
    const where = join(r.home, folder);
    const first = install(r, ['--home', where, '--name', name]);
    assert.ok(!first.all.includes('Found the runner'), first.all);
    const unit = read(r.unit), token = read(join(where, 'token'));
    newerCode(r);
    const res = install(r);
    assert.ok(res.stdout.includes(found(where)), res.all);
    assert.equal(app(where), '// new\n');
    assert.equal(read(join(where, 'token')), token);
    assert.equal(joins(r), 1, 'the join code is not used again');
    assert.equal(read(r.unit), unit);
    assert.equal(existsSync(r.fallback), false);
    done(r);
  });
}

test('a folder written relative in the service file is the one under the home folder, where the service starts', () => {
  const r = rig();
  const where = join(r.home, 'elsewhere');
  install(r, ['--home', where]);
  writeFileSync(r.unit, read(r.unit).replace(`--home "${where}"`, '--home "elsewhere"'));
  newerCode(r);
  assert.ok(install(r).stdout.includes(found(where)));
  assert.equal(app(where), '// new\n');
  assert.equal(existsSync(r.fallback), false);
  done(r);
});

test('a given folder, by option or by setting, wins over the service file', () => {
  for (const given of ['option', 'setting'] as const) {
    const r = rig();
    const old = join(r.home, 'old'), chosen = join(r.home, 'chosen');
    install(r, ['--home', old, '--name', 'laptop']);
    newerCode(r);
    const res = given === 'option' ? run(r, ['--home', chosen]) : run(r, [], { VIBMNGR_RUNNER_HOME: chosen });
    assert.equal(res.status, 0, res.all);
    assert.ok(!res.all.includes('Found the runner'), res.all);
    assert.equal(app(chosen), '// new\n');
    assert.equal(app(old), '// old\n');
    assert.ok(read(r.unit).includes(`--home "${chosen}"`));
    done(r);
  }
});

test('a service file that is stale, in another form or holds commands leads to the default folder, and nothing in it runs', () => {
  const r = rig();
  const where = join(r.home, 'elsewhere'), ran = join(r.root, 'ran');
  const line = (folder: string, name = 'laptop') => `ExecStart="${r.node}" "${folder}/app/runner/index.ts" --server "https://vibmngr.example.com" --home "${folder}" --name "${name}"`;
  const emptyToken = join(r.home, 'empty');
  mkdirSync(emptyToken); writeFileSync(join(emptyToken, 'token'), '');
  mkdirSync(where); writeFileSync(join(where, 'token'), `${TOKEN}\n`);
  const cases: [string, string][] = [
    ['the folder is gone', line(join(r.home, 'gone'))],
    ['the token is empty', line(emptyToken)],
    ['another form', `ExecStart=/usr/bin/node x.js --home ${where}`],
    ['words after the name', `${line(where)} --extra`],
    ['two start lines', `${line(where)}\n${line(where)}`],
    ['a single dollar sign', line(where, 'a$b')],
    ['a command', line(`$(touch ${ran})`)],
    ['a command written doubled', line(`$$(touch ${ran})`, `$$(touch ${ran})`)],
    ['backquotes', line(`\`touch ${ran}\``, `\`touch ${ran}\``)],
    ['a command outside the values', `touch ${ran}\n$(touch ${ran})\nExecStart=$(touch ${ran})`],
  ];
  for (const [label, text] of cases) {
    rmSync(r.fallback, { recursive: true, force: true });
    mkdirSync(r.units, { recursive: true }); writeFileSync(r.unit, `[Service]\n${text}\n`);
    const res = run(r);
    assert.equal(res.status, 0, `${label}: ${res.all}`);
    assert.ok(!res.all.includes('Found the runner'), `${label}: ${res.all}`);
    assert.equal(app(r.fallback), '// old\n', label);
    assert.ok(read(r.unit).includes(`--home "${r.fallback}"`), label);
    assert.equal(existsSync(ran), false, `${label}: something in the file was run`);
  }
  done(r);
});

test('the dry run names the folder it found and changes nothing', () => {
  const r = rig();
  const where = join(r.home, 'elsewhere');
  install(r, ['--home', where, '--name', 'laptop']);
  newerCode(r);
  const before = everything(r.root);
  const res = install(r, ['--dry-run']);
  assert.ok(res.stdout.includes(found(where)), res.all);
  assert.ok(res.stdout.includes(`Runner folder: ${where}`), res.all);
  assert.deepEqual(everything(r.root), before);
  done(r);
});

test('without a service manager a second run says to stop the old runner first, a first install does not', () => {
  const r = rig();
  const none = ['--systemctl', join(r.root, 'no-such-systemctl')];
  const stop = 'If the runner is running now, stop it first: it still runs the older version.';
  const where = ['--home', join(r.home, 'elsewhere')];
  assert.ok(!install(r, [...where, ...none, '--dry-run']).stdout.includes(stop));
  assert.ok(!install(r, [...where, ...none]).stdout.includes(stop));
  for (const more of [none, [...none, '--dry-run']]) {
    const { stdout } = install(r, more);
    assert.ok(stdout.includes(stop), stdout);
    assert.ok(stdout.indexOf(stop) < stdout.indexOf('Start it by hand'), stdout);
  }
  assert.ok(!install(r).stdout.includes(stop), 'with a service manager it is restarted, so nothing is to stop');
  done(r);
});
