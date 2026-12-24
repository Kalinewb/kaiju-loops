import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// A service file that does not lead to the earlier runner: the installer still installs in the default folder, and says
// that this adds the computer as a new one. Stand-ins for node, git, systemctl and loginctl: no network, nothing installed here.

const SCRIPT = resolve(import.meta.dirname, '..', 'install', 'runner-install.sh');
const CODE = 'JC-SECRET-4821';
const TOKEN = 'vmr_faketokenvalue';
const SAID = 'There is a service file of an earlier runner on this computer, but it does not lead to that runner. ' +
  'This adds the computer as a new one. To update the earlier runner instead, stop now and run the line again with --home and its folder.';

interface Rig { root: string; home: string; units: string; unit: string; source: string; node: string; git: string; systemctl: string; loginctl: string; fallback: string; earlier: string }

function script(path: string, body: string) { writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`); chmodSync(path, 0o755); }

/** A computer with an earlier runner in `earlier` and no service file yet. */
function rig(): Rig {
  const root = mkdtempSync(join(tmpdir(), 'vm-not-found-'));
  const home = join(root, 'home'), units = join(root, 'units');
  const r: Rig = { root, home, units, unit: join(units, 'vibmngr-runner.service'), source: join(root, 'src'),
    node: join(root, 'node'), git: join(root, 'git'), systemctl: join(root, 'systemctl'), loginctl: join(root, 'loginctl'),
    fallback: join(home, '.local', 'share', 'vibmngr-runner'), earlier: join(home, 'elsewhere') };
  mkdirSync(home); mkdirSync(units); mkdirSync(join(r.source, 'runner'), { recursive: true }); mkdirSync(join(r.source, 'shared'));
  writeFileSync(join(r.source, 'runner', 'index.ts'), '// new\n'); writeFileSync(join(r.source, 'package.json'), '{"type":"module"}\n');
  mkdirSync(r.earlier); writeFileSync(join(r.earlier, 'token'), `${TOKEN}\n`);
  script(r.node, `if [ "$1" = "--version" ]; then echo v24.1.0; exit 0; fi
home=""; join=0; [ -n "\${VIBMNGR_JOIN_CODE:-}" ] && join=1
while [ $# -gt 0 ]; do case "$1" in --home) home="$2"; shift;; esac; shift; done
if [ "$join" = 1 ]; then mkdir -p "$home"; echo ${TOKEN} > "$home/token"; fi`);
  script(r.git, 'exit 0'); script(r.systemctl, 'exit 0');
  script(r.loginctl, 'if [ "$1" = "show-user" ]; then echo Linger=yes; fi');
  return r;
}

/** The installer as the update line runs it: no --home unless given in `more`. */
function install(r: Rig, more: string[] = [], env: Record<string, string> = {}) {
  const res = spawnSync('bash', [SCRIPT, '--join', CODE, '--server', 'https://vibmngr.example.com', '--node', r.node, '--git', r.git,
    '--systemctl', r.systemctl, '--loginctl', r.loginctl, '--unit-dir', r.units, '--source', r.source, ...more],
    { encoding: 'utf8', cwd: r.root, env: { PATH: process.env.PATH ?? '', HOME: r.home, USER: 'tester', VIBMNGR_ALLOW_ROOT: '1', ...env } });
  const all = `${res.stdout}${res.stderr}`;
  assert.equal(res.status, 0, all);
  assert.ok(!all.includes(CODE) && !all.includes(TOKEN), 'the code and the token are never printed');
  return all;
}

const read = (path: string) => readFileSync(path, 'utf8');
const times = (out: string) => out.split(SAID).length - 1;
const line = (r: Rig, folder: string) =>
  `ExecStart="${r.node}" "${folder}/app/runner/index.ts" --server "https://vibmngr.example.com" --home "${folder}" --name "laptop"`;
const service = (r: Rig, text: string) => writeFileSync(r.unit, `[Service]\n${text}\n`);
const done = (r: Rig) => rmSync(r.root, { recursive: true, force: true });
const everything = (dir: string) => readdirSync(dir, { withFileTypes: true, recursive: true })
  .map((e) => { const p = join(e.parentPath, e.name); return e.isFile() ? `${p}\n${read(p)}` : p; }).sort();

const UNUSABLE: [string, (r: Rig) => string][] = [
  ['a start line in another form', (r) => `ExecStart=/usr/bin/node x.js --home ${r.earlier}`],
  ['a folder that is gone', (r) => line(r, join(r.home, 'gone'))],
  ['an empty token', (r) => { writeFileSync(join(r.earlier, 'token'), ''); return line(r, r.earlier); }],
  ['two start lines', (r) => `${line(r, r.earlier)}\n${line(r, r.earlier)}`],
];

for (const [label, text] of UNUSABLE) {
  test(`with ${label}, the dry run and the real run say once that this adds a new computer`, () => {
    const r = rig();
    service(r, text(r));
    const before = everything(r.root);
    const dry = install(r, ['--dry-run']);
    assert.equal(times(dry), 1, dry);
    assert.deepEqual(everything(r.root), before, 'the dry run changes nothing');
    const out = install(r);
    assert.equal(times(out), 1, out);
    const installed = out.indexOf(`Installed the runner in ${r.fallback}.`);
    assert.ok(installed > out.indexOf(SAID), out);
    assert.equal(read(join(r.fallback, 'app', 'runner', 'index.ts')), '// new\n');
    assert.ok(read(r.unit).includes(`--home "${r.fallback}"`));
    done(r);
  });
}

test('a service file that cannot be read counts as there', { skip: process.getuid?.() === 0 && 'the administrator reads every file' }, () => {
  const r = rig();
  service(r, line(r, r.earlier));
  chmodSync(r.unit, 0o000);
  assert.equal(times(install(r, ['--dry-run'])), 1);
  assert.equal(times(install(r)), 1);
  done(r);
});

test('nothing is said without a service file, with the earlier runner found, or with a token in the default folder', () => {
  const r = rig();
  const quiet = () => {
    for (const more of [['--dry-run'], []]) {
      const out = install(r, more);
      assert.equal(times(out), 0, out);
    }
  };
  quiet(); // No service file.
  rmSync(r.fallback, { recursive: true, force: true });
  service(r, line(r, r.earlier));
  quiet(); // The earlier runner is found.
  mkdirSync(r.fallback, { recursive: true }); writeFileSync(join(r.fallback, 'token'), `${TOKEN}\n`);
  service(r, line(r, join(r.home, 'gone')));
  quiet(); // The default folder has joined already.
  done(r);
});

test('nothing is said when a folder is given, by option or by setting', () => {
  for (const given of ['option', 'setting'] as const) {
    const r = rig();
    const chosen = join(r.home, 'chosen');
    for (const dry of [['--dry-run'], []]) {
      service(r, line(r, join(r.home, 'gone')));
      const out = given === 'option' ? install(r, ['--home', chosen, ...dry]) : install(r, dry, { VIBMNGR_RUNNER_HOME: chosen });
      assert.equal(times(out), 0, out);
    }
    done(r);
  }
});

test('running the line again with --home and the earlier folder, as said, updates that runner and keeps its token', () => {
  const r = rig();
  service(r, 'ExecStart=/usr/bin/node x.js');
  assert.equal(times(install(r)), 1);
  writeFileSync(join(r.earlier, 'token'), 'vmr_earliertoken\n');
  const out = install(r, ['--home', r.earlier]);
  assert.equal(times(out), 0, out);
  assert.ok(out.includes('This machine has joined already. Keeping its token.'), out);
  assert.equal(read(join(r.earlier, 'token')), 'vmr_earliertoken\n');
  assert.equal(read(join(r.earlier, 'app', 'runner', 'index.ts')), '// new\n');
  assert.ok(read(r.unit).includes(`--home "${r.earlier}"`));
  done(r);
});

test('what the service file holds is never printed and never run', () => {
  const r = rig();
  const ran = join(r.root, 'ran'), secret = 'made-up-secret-7731';
  for (const dry of [['--dry-run'], []]) {
    service(r, [`Environment=API_KEY=${secret}`, `ExecStartPre=$(touch ${ran})`, `touch ${ran}`,
      `ExecStart="${r.node}" "$(touch ${ran})/app/runner/index.ts" --server "${secret}" --home "\`touch ${ran}\`" --name "$(touch ${ran})"`].join('\n'));
    const out = install(r, dry);
    assert.equal(times(out), 1, out);
    assert.ok(!out.includes(secret) && !out.includes(ran), out);
    assert.equal(existsSync(ran), false, 'something in the file was run');
  }
  done(r);
});
