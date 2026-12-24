import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

// Without a service manager the installer prints a line to start the runner by hand, and the owner pastes it as it is.
// The shell must take every folder name literally. Stand-ins for node and git: no network, nothing installed on this machine.

const SCRIPT = resolve(import.meta.dirname, '..', 'install', 'runner-install.sh');
const CODE = 'JC-SECRET-4821';
const TOKEN = 'vmr_faketokenvalue';
const SERVER = 'https://vibmngr.example.com';
const START = 'Start it by hand with: ';

function script(path: string, body: string) { writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`); chmodSync(path, 0o755); }

/** A home, a source folder and stand-ins. The stand-in for Node writes the arguments it got, one per line. */
function rig(nodeName = 'node') {
  const root = mkdtempSync(join(tmpdir(), 'vm-byhand-'));
  const r = { root, home: join(root, 'home'), units: join(root, 'units'), source: join(root, 'src'), node: join(root, nodeName), git: join(root, 'git') };
  mkdirSync(r.home); mkdirSync(join(r.source, 'runner'), { recursive: true }); mkdirSync(join(r.source, 'shared'));
  writeFileSync(join(r.source, 'runner', 'index.ts'), '// runner\n'); writeFileSync(join(r.source, 'package.json'), '{"type":"module"}\n');
  script(r.node, `if [ "$1" = "--version" ]; then echo v24.1.0; exit 0; fi
printf '%s\\n' "$@"
home=""; while [ $# -gt 0 ]; do case "$1" in --home) home="$2"; shift;; esac; shift; done
[ -z "\${VIBMNGR_JOIN_CODE:-}" ] || { mkdir -p "$home"; echo ${TOKEN} > "$home/token"; }`);
  script(r.git, 'exit 0');
  return r;
}
type Rig = ReturnType<typeof rig>;

const hidden = (all: string) => assert.ok(!all.includes(CODE) && !all.includes(TOKEN), 'the code and the token are never printed');

function installer(r: Rig, folder: string, more: string[] = [], path = process.env.PATH ?? '') {
  const res = spawnSync('bash', [SCRIPT, '--join', CODE, '--server', SERVER, '--home', folder, '--node', r.node, '--git', r.git,
    '--systemctl', join(r.root, 'no-such-systemctl'), '--unit-dir', r.units, '--source', r.source, ...more],
    { encoding: 'utf8', cwd: r.root, env: { PATH: path, HOME: r.home, USER: 'tester', VIBMNGR_ALLOW_ROOT: '1' } });
  const all = `${res.stdout}${res.stderr}`;
  hidden(all);
  return { ...res, all };
}

/** What the owner's shell does with a pasted command. */
function paste(r: Rig, command: string) {
  const res = spawnSync('bash', ['-c', command], { encoding: 'utf8', cwd: r.root, env: { PATH: process.env.PATH ?? '', HOME: r.home } });
  hidden(`${res.stdout}${res.stderr}`);
  assert.equal(res.status, 0, `${command}\n${res.stderr}`);
  return res.stdout;
}

const byHand = (output: string) => {
  const line = output.split('\n').map((l) => l.trim()).find((l) => l.startsWith(START));
  assert.ok(line, output);
  return line;
};
const everything = (dir: string) => readdirSync(dir, { withFileTypes: true, recursive: true })
  .map((e) => { const p = join(e.parentPath, e.name); return e.isFile() ? `${p}\n${readFileSync(p, 'utf8')}` : p; }).sort();
const noneRan = (r: Rig) => assert.deepEqual(
  readdirSync(r.root, { recursive: true, encoding: 'utf8' }).filter((p) => basename(p) === 'ran'), [], 'something in a folder name was run');

/** Installs into `folder`, pastes the printed line and checks the runner gets exactly its arguments. */
function check(r: Rig, folder: string) {
  const where = join(r.home, folder);
  const before = everything(r.root);
  const dry = installer(r, where, ['--dry-run']);
  assert.equal(dry.status, 0, dry.all);
  assert.deepEqual(everything(r.root), before, 'the dry run changes nothing');
  const real = installer(r, where);
  assert.equal(real.status, 0, real.all);
  const line = byHand(real.stdout);
  assert.equal(byHand(dry.stdout), line);
  assert.deepEqual(paste(r, line.slice(START.length)).split('\n'),
    [join(where, 'app', 'runner', 'index.ts'), '--server', SERVER, '--home', where, '']);
  noneRan(r);
  return line;
}

for (const [label, folder] of [
  ['a space', 'my runner'],
  ['a dollar sign and a name of a setting', 'run$HOME'],
  ['a backslash', 'run\\ner'],
  ['a single quote', "owner's runner"],
  ['a command in brackets', 'run$(touch ran)'],
  ['a command in backquotes', 'run`touch ran`'],
  ['all of them', "a b $HOME c\\d e's $(touch ran) `touch ran`"],
] as const) {
  test(`the by-hand line starts the runner in a folder whose name holds ${label}`, () => {
    const r = rig();
    check(r, folder);
    rmSync(r.root, { recursive: true, force: true });
  });
}

test('the by-hand line starts a Node whose path holds a space and a dollar sign', () => {
  const r = rig('my $HOME node');
  check(r, 'runner');
  rmSync(r.root, { recursive: true, force: true });
});

test('an ordinary folder stands in the by-hand line as it is written', () => {
  const r = rig();
  assert.ok(check(r, 'runner').includes(`--home ${join(r.home, 'runner')}`));
  rmSync(r.root, { recursive: true, force: true });
});

test('the advice for a token that cannot be made private is safe to paste', () => {
  const r = rig();
  const bin = join(r.root, 'bin'), where = join(r.home, "a b $HOME c\\d e's $(touch ran) `touch ran`");
  mkdirSync(bin);
  script(join(bin, 'chmod'), '[ "$1" != 600 ] || exit 1\nexec /bin/chmod "$@"');
  const res = installer(r, where, [], `${bin}:${process.env.PATH ?? ''}`);
  assert.equal(res.status, 1, res.all);
  const command = res.stderr.split('\n').find((l) => l.startsWith('What to do: Run: '))?.slice('What to do: Run: '.length);
  assert.ok(command, res.all);
  chmodSync(join(where, 'token'), 0o644);
  paste(r, command);
  assert.equal(statSync(join(where, 'token')).mode & 0o777, 0o600);
  noneRan(r);
  rmSync(r.root, { recursive: true, force: true });
});
