import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup } from './helpers/server.ts';

// The failure paths of the served install: a download that fails, a package that is not an archive, an archive without the runner,
// and an update that fails after a good install. Same rig as test/runner-install-served.test.ts (stand-ins for node, git, systemctl,
// curl; the real bash and tar; no network). The curl stand-in does what the file `curl-mode` says.

const SERVER = 'http://localhost:3210';
const CODE = 'JC-FAILED-4412';
const TOKEN = 'vmr_failedtokenvalue';

function script(path: string, body: string) { writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`); chmodSync(path, 0o755); }

async function rig(t: { after: (fn: () => void) => void }) {
  const s = setup(); t.after(s.close);
  const root = mkdtempSync(join(tmpdir(), 'vm-served-fail-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const res0 = await s.raw('/runner-package.tgz'); assert.equal(res0.status, 200);
  const good = join(root, 'good.tgz'); writeFileSync(good, Buffer.from(await res0.arrayBuffer()));
  const installer = join(root, 'install-runner.sh'); writeFileSync(installer, Buffer.from(await (await s.raw('/install-runner.sh')).arrayBuffer()));
  const bogus = join(root, 'bogus.tgz'); writeFileSync(bogus, Buffer.alloc(2048, 0x5a));
  const onlyPkg = join(root, 'pkgsrc'); mkdirSync(onlyPkg); writeFileSync(join(onlyPkg, 'package.json'), '{"name":"x"}\n');
  const noRunner = join(root, 'norunner.tgz');
  const tarred = spawnSync('tar', ['-czf', noRunner, '-C', onlyPkg, 'package.json']); assert.equal(tarred.status, 0);
  const r = {
    root, home: join(root, 'home'), runnerHome: join(root, 'home', 'runner'), units: join(root, 'units'), mode: join(root, 'curl-mode'),
    node: join(root, 'node'), git: join(root, 'git'), systemctl: join(root, 'systemctl'), curl: join(root, 'curl'),
  };
  mkdirSync(r.home);
  const mode = (m: 'good' | 'fail' | 'corrupt' | 'norunner') => writeFileSync(r.mode, m);
  script(r.node, `if [ "$1" = "--version" ]; then echo v24.1.0; exit 0; fi
home=""; while [ $# -gt 0 ]; do case "$1" in --home) home="$2"; shift;; esac; shift; done
if [ -n "\${VIBMNGR_JOIN_CODE:-}" ]; then mkdir -p "$home"; echo ${TOKEN} > "$home/token"; chmod 644 "$home/token"; fi`);
  script(r.git, 'exit 0');
  script(r.systemctl, 'exit 0');
  script(r.curl, `out=""; while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift;; esac; shift; done
case "$(cat "${r.mode}")" in
  good) cp "${good}" "$out";;
  corrupt) cp "${bogus}" "$out";;
  norunner) cp "${noRunner}" "$out";;
  *) exit 22;;
esac`);
  const run = () => {
    const res = spawnSync('bash', [installer, '--join', CODE, '--server', SERVER, '--home', r.runnerHome, '--node', r.node, '--git', r.git,
      '--systemctl', r.systemctl, '--unit-dir', r.units, '--curl', r.curl, '--name', 'laptop'],
    { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: r.home, VIBMNGR_ALLOW_ROOT: '1' } });
    return { ...res, all: `${res.stdout}${res.stderr}` };
  };
  return { r, run, mode };
}

function allFiles(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) if (e.isFile()) { const p = join(e.parentPath, e.name); out.set(p, readFileSync(p, 'utf8')); }
  return out;
}

type R = Awaited<ReturnType<typeof rig>>['r'];
function assertNothingLeft(r: R, all: string) {
  assert.ok(!existsSync(join(r.runnerHome, 'app')), 'an app folder was left');
  assert.ok(!existsSync(join(r.runnerHome, 'token')), 'a token was left');
  assert.deepEqual((existsSync(r.runnerHome) ? readdirSync(r.runnerHome) : []).filter((n) => n.startsWith('.install.')), [], 'a working folder was left');
  assert.deepEqual(existsSync(r.units) ? readdirSync(r.units) : [], [], 'a service file was left');
  assertNoSecrets(r, all);
}
function assertNoSecrets(r: R, all: string) {
  assert.ok(!all.includes(CODE) && !all.includes(TOKEN), 'the code or token is in the output');
  for (const [path, text] of [...allFiles(r.home), ...allFiles(r.units)]) {
    if (!path.endsWith('/token')) assert.ok(!text.includes(TOKEN), `token leaked into ${path}`);
    assert.ok(!text.includes(CODE), `join code leaked into ${path}`);
  }
}
function assertFailedInPlainWords(res: { status: number | null; all: string }, said: RegExp) {
  assert.equal(res.status, 1, res.all);
  assert.match(res.all, said);
  assert.match(res.all, /What to do:/);
}

test('when the download fails the install stops in plain words and leaves nothing behind', async (t) => {
  const { r, run, mode } = await rig(t);
  mode('fail');
  const res = run();
  assertFailedInPlainWords(res, /I could not download the runner/);
  assertNothingLeft(r, res.all);
});

test('a corrupt package is reported as not unpackable and leaves nothing behind', async (t) => {
  const { r, run, mode } = await rig(t);
  mode('corrupt');
  const res = run();
  assertFailedInPlainWords(res, /could not be unpacked/);
  assertNothingLeft(r, res.all);
});

test('a package without the runner is reported as such and leaves nothing behind', async (t) => {
  const { r, run, mode } = await rig(t);
  mode('norunner');
  const res = run();
  assertFailedInPlainWords(res, /did not hold the runner/);
  assertNothingLeft(r, res.all);
});

test('an update that fails leaves the first install untouched', async (t) => {
  const { r, run, mode } = await rig(t);
  mode('good');
  const first = run();
  assert.equal(first.status, 0, first.all);
  const index = join(r.runnerHome, 'app', 'runner', 'index.ts');
  const before = readFileSync(index);
  const token = join(r.runnerHome, 'token');
  const unit = join(r.units, 'vibmngr-runner.service');
  const unitBefore = readFileSync(unit);
  assert.ok(statSync(token).isFile());

  mode('fail');
  const res = run();
  assertFailedInPlainWords(res, /I could not download the runner/);
  assert.ok(readFileSync(index).equals(before), 'the installed runner changed');
  assert.ok(existsSync(token), 'the token was lost');
  assert.ok(existsSync(unit) && readFileSync(unit).equals(unitBefore), 'the service file changed or was lost');
  assert.deepEqual(readdirSync(r.runnerHome).filter((n) => n.startsWith('.install.')), [], 'a working folder was left');
  assert.ok(!existsSync(join(r.runnerHome, 'app.old')), 'an app.old folder was left');
  assertNoSecrets(r, `${first.all}${res.all}`);
});

// V-181: the join, a cut-short download, the service and the unit folder.
const joinRefused = (r: R) => script(r.node, `if [ "$1" = "--version" ]; then echo v24.1.0; exit 0; fi
echo "refused code $VIBMNGR_JOIN_CODE" >&2; exit 1`);

test('a join VibMngr did not accept this machine stops in plain words, leaves no token or service, and a second run finishes', async (t) => {
  const { r, run, mode } = await rig(t);
  mode('good');
  const working = readFileSync(r.node, 'utf8');
  joinRefused(r);
  const res = run();
  assertFailedInPlainWords(res, /VibMngr did not accept this machine/);
  assert.ok(!existsSync(join(r.runnerHome, 'token')), 'a token was left');
  assert.deepEqual(existsSync(r.units) ? readdirSync(r.units) : [], [], 'a service file was left');
  assert.deepEqual(readdirSync(r.runnerHome).filter((n) => n.startsWith('.install.')), [], 'a working folder was left');
  assertNoSecrets(r, res.all);

  writeFileSync(r.node, working); chmodSync(r.node, 0o755);
  const again = run();
  assert.equal(again.status, 0, again.all);
  assert.ok(statSync(join(r.runnerHome, 'token')).isFile());
  assert.ok(statSync(join(r.units, 'vibmngr-runner.service')).isFile());
  assertNoSecrets(r, `${res.all}${again.all}`);
});

for (const kind of ['half', 'empty'] as const) {
  const cut = (r: R, root: string) => {
    const good = readFileSync(join(root, 'good.tgz'));
    const file = join(root, `${kind}.tgz`);
    writeFileSync(file, kind === 'half' ? good.subarray(0, Math.floor(good.length / 2)) : Buffer.alloc(0));
    script(r.curl, `out=""; while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift;; esac; shift; done\ncp "${file}" "$out"`);
  };
  const said = /could not be unpacked|did not hold the runner/;

  test(`a download cut short (${kind}) is refused in plain words and leaves nothing behind on a first install`, async (t) => {
    const { r, run } = await rig(t);
    cut(r, r.root);
    const res = run();
    assertFailedInPlainWords(res, said);
    assertNothingLeft(r, res.all);
  });

  test(`a download cut short (${kind}) over a good install leaves the app and the token as they were`, async (t) => {
    const { r, run, mode } = await rig(t);
    mode('good');
    const first = run();
    assert.equal(first.status, 0, first.all);
    const appBefore = allFiles(join(r.runnerHome, 'app'));
    const tokenBefore = readFileSync(join(r.runnerHome, 'token'));
    assert.ok(appBefore.size > 0);
    cut(r, r.root);
    const res = run();
    assertFailedInPlainWords(res, said);
    assert.deepEqual(allFiles(join(r.runnerHome, 'app')), appBefore, 'the installed app changed');
    assert.ok(readFileSync(join(r.runnerHome, 'token')).equals(tokenBefore), 'the token changed');
    assert.deepEqual(readdirSync(r.runnerHome).filter((n) => n.startsWith('.install.') || n === 'app.old'), [], 'a working folder was left');
    assertNoSecrets(r, `${first.all}${res.all}`);
  });
}

test('a service that would not start says what to do, keeps the token and app, and a second run finishes', async (t) => {
  const { r, run, mode } = await rig(t);
  mode('good');
  script(r.systemctl, 'exit 1');
  const res = run();
  assertFailedInPlainWords(res, /The service is written but would not start/);
  assert.ok(statSync(join(r.runnerHome, 'token')).isFile(), 'the token was lost');
  assert.ok(existsSync(join(r.runnerHome, 'app', 'runner', 'index.ts')), 'the app was lost');
  assert.deepEqual(readdirSync(r.runnerHome).filter((n) => n.startsWith('.install.')), [], 'a working folder was left');
  assertNoSecrets(r, res.all);

  script(r.systemctl, 'exit 0');
  const again = run();
  assert.equal(again.status, 0, again.all);
  assertNoSecrets(r, `${res.all}${again.all}`);
});

test('a file where the service folder should be says it could not make the folder, and a second run finishes', async (t) => {
  const { r, run, mode } = await rig(t);
  mode('good');
  writeFileSync(r.units, 'not a folder');
  const res = run();
  assertFailedInPlainWords(res, /I could not make the folder/);
  assert.ok(!res.all.includes(CODE) && !res.all.includes(TOKEN), 'the code or token is in the output');
  assert.deepEqual(readdirSync(r.runnerHome).filter((n) => n.startsWith('.install.')), [], 'a working folder was left');

  rmSync(r.units);
  const again = run();
  assert.equal(again.status, 0, again.all);
  assert.ok(statSync(join(r.units, 'vibmngr-runner.service')).isFile());
  assertNoSecrets(r, `${res.all}${again.all}`);
});
