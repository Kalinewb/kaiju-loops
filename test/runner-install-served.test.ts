import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setup } from './helpers/server.ts';

// The whole path: the script and the package the server hands out, saved as a machine would save them, finish an install together.
// Same stand-ins as test/runner-install.test.ts (node, git, systemctl, curl); the real bash and tar; no network.

const ROOT = resolve(import.meta.dirname, '..');
const SERVER = 'http://localhost:3210';
const CODE = 'JC-SERVED-7305';
const TOKEN = 'vmr_servedtokenvalue';

function script(path: string, body: string) { writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`); chmodSync(path, 0o755); }

async function rig(t: { after: (fn: () => void) => void }) {
  const s = setup(); t.after(s.close);
  const root = mkdtempSync(join(tmpdir(), 'vm-served-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const fetched = async (path: string) => { const res = await s.raw(path); assert.equal(res.status, 200, path); return Buffer.from(await res.arrayBuffer()); };
  const installer = join(root, 'install-runner.sh'); writeFileSync(installer, await fetched('/install-runner.sh'));
  const tgz = join(root, 'runner-package.tgz'); writeFileSync(tgz, await fetched('/runner-package.tgz'));
  const r = {
    root, installer, home: join(root, 'home'), runnerHome: join(root, 'home', 'runner'), units: join(root, 'units'), calls: join(root, 'calls.txt'),
    node: join(root, 'node'), git: join(root, 'git'), systemctl: join(root, 'systemctl'), curl: join(root, 'curl'),
  };
  mkdirSync(r.home);
  script(r.node, `if [ "$1" = "--version" ]; then echo v24.1.0; exit 0; fi
home=""; while [ $# -gt 0 ]; do case "$1" in --home) home="$2"; shift;; esac; shift; done
if [ -n "\${VIBMNGR_JOIN_CODE:-}" ]; then mkdir -p "$home"; echo ${TOKEN} > "$home/token"; chmod 644 "$home/token"; fi`);
  script(r.git, 'exit 0');
  script(r.systemctl, `echo "systemctl $*" >> "${r.calls}"`);
  // Fails unless it is asked for the server's package; otherwise puts the saved package where -o says.
  script(r.curl, `echo "curl $*" >> "${r.calls}"
out=""; url=""; while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift;; http*) url="$1";; esac; shift; done
[ "$url" = "${SERVER}/runner-package.tgz" ] || { echo "unexpected url: $url" >&2; exit 22; }
cp "${tgz}" "$out"`);
  const args = (more: string[] = []) => ['--join', CODE, '--server', SERVER, '--home', r.runnerHome, '--node', r.node, '--git', r.git,
    '--systemctl', r.systemctl, '--unit-dir', r.units, '--curl', r.curl, '--name', 'laptop', ...more];
  const run = (more: string[] = []) => {
    const res = spawnSync('bash', [installer, ...args(more)], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: r.home, VIBMNGR_ALLOW_ROOT: '1' } });
    return { ...res, all: `${res.stdout}${res.stderr}` };
  };
  return { s, r, run, fetched };
}

function allFiles(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) if (e.isFile()) { const p = join(e.parentPath, e.name); out.set(p, readFileSync(p, 'utf8')); }
  return out;
}

test('the served script installs the served package: downloaded, unpacked, joined, token private', async (t) => {
  const { r, run } = await rig(t);
  const res = run();
  assert.equal(res.status, 0, res.all);
  assert.match(readFileSync(r.calls, 'utf8'), /curl .*http:\/\/localhost:3210\/runner-package\.tgz/);

  const app = join(r.runnerHome, 'app');
  assert.ok(readFileSync(join(app, 'runner', 'index.ts')).equals(readFileSync(join(ROOT, 'runner', 'index.ts'))), 'runner/index.ts differs from the repo');
  assert.ok(statSync(join(app, 'shared')).isDirectory());
  assert.ok(statSync(join(app, 'package.json')).isFile());
  for (const none of ['node_modules', 'test', '.env']) assert.ok(!existsSync(join(app, none)), `${none} must not be installed`);

  const token = join(r.runnerHome, 'token');
  assert.equal(statSync(token).mode & 0o777, 0o600);
  assert.ok(existsSync(join(r.units, 'vibmngr-runner.service')));
  for (const [path, text] of allFiles(r.home)) {
    if (path !== token) assert.ok(!text.includes(TOKEN), `token leaked into ${path}`);
    assert.ok(!text.includes(CODE), `join code leaked into ${path}`);
  }
  assert.ok(!res.all.includes(CODE) && !res.all.includes(TOKEN));
});

test('a dry run of the served script says where it would download from and changes nothing', async (t) => {
  const { r, run } = await rig(t);
  const res = run(['--dry-run']);
  assert.equal(res.status, 0, res.all);
  assert.match(res.all, /Download the runner from: http:\/\/localhost:3210\/runner-package\.tgz/);
  assert.ok(!existsSync(r.runnerHome));
  assert.ok(!existsSync(r.units));
  assert.ok(!existsSync(r.calls), 'nothing was called');
  assert.ok(!res.all.includes(CODE));
});

test('the served script piped into bash prints the options', async (t) => {
  const { s } = await rig(t);
  const body = Buffer.from(await (await s.raw('/install-runner.sh')).arrayBuffer());
  const res = spawnSync('bash', ['-s', '--', '--help'], { input: body, encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } });
  assert.equal(res.status, 0, res.stderr);
  for (const option of ['--join', '--server', '--home', '--source', '--dry-run']) assert.ok(res.stdout.includes(option), `help does not show ${option}`);
});
