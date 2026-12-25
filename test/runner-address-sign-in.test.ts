// A server address with a sign-in in it: fetch refuses every such address, so the runner and the installer say so before
// anything is sent, written or downloaded, and never print the sign-in.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasSignIn } from '../runner/index.ts';
import { words } from '../shared/words.ts';

const RUNNER = fileURLToPath(new URL('../runner/index.ts', import.meta.url));
const SCRIPT = resolve(import.meta.dirname, '..', 'install', 'runner-install.sh');
const USER = 'zorbuser';
const PASS = 'qx7secretword';
const CODE = 'JC-SECRET-4821';
const SECRETS = new RegExp(`${USER}|${PASS}|${CODE}`);
const SENTENCE = words('runner_address_sign_in').plain;

function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'vm-sign-in-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runRunner(args: string[], env: Record<string, string> = {}): Promise<{ status: number | null; out: string; err: string }> {
  const child = spawn(process.execPath, [RUNNER, ...args], { env: { PATH: process.env.PATH ?? '', ...env }, timeout: 30_000 });
  let out = '', err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  return new Promise((done) => child.on('close', (status) => done({ status, out, err })));
}

test('a join, a key check and a start with a sign-in say the sentence, end with 1 and send nothing', async (t) => {
  let requests = 0;
  const server = createServer((_req, res) => { requests++; res.end('{}'); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); });
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const address of [`http://${USER}:${PASS}@${host}`, `http://${USER}@${host}`]) {
    const home = folder(t);
    const tokenFile = join(home, 'token');
    const expected = { status: 1, out: '', err: `${SENTENCE}\n` };
    const joined = await runRunner(['--server', address, '--home', home], { VIBMNGR_JOIN_CODE: CODE });
    assert.deepEqual(joined, expected);
    assert.ok(!existsSync(tokenFile), 'the join wrote no token file');
    writeFileSync(tokenFile, 'vmr_madeUpTokenForThisTest\n', { mode: 0o600 });
    const checked = await runRunner(['--check-key', '--server', address, '--home', home, '--token-file', tokenFile]);
    assert.deepEqual(checked, expected);
    const started = await runRunner(['--server', address, '--home', home]);
    assert.deepEqual(started, expected);
    for (const r of [joined, checked, started]) assert.doesNotMatch(r.out + r.err, SECRETS);
  }
  assert.equal(requests, 0);
});

test('which addresses hold a sign-in', () => {
  for (const address of [
    'http://name@vibmngr.example', 'https://name:word@vibmngr.example:3210/', 'http://:word@vibmngr.example',
    'http://name:pa/ss@vibmngr.example', 'name:word@vibmngr.example', 'name@vibmngr.example',
  ]) assert.equal(hasSignIn(address), true, address);
  for (const address of [
    'https://vibmngr.example', 'http://vibmngr.example:3210', 'http://[::1]:3000', 'https://vibmngr.example/team@home', 'vibmngr.example',
  ]) assert.equal(hasSignIn(address), false, address);
});

/** Stand-ins for node, git, curl and systemctl. Every call of node and curl is noted in calls.txt. */
function rig(t: TestContext) {
  const root = folder(t);
  const r = { root, home: join(root, 'home'), runnerHome: join(root, 'home', 'runner'), units: join(root, 'units'), source: join(root, 'src'), calls: join(root, 'calls.txt') };
  mkdirSync(r.home); mkdirSync(join(r.source, 'runner'), { recursive: true }); mkdirSync(join(r.source, 'shared'));
  writeFileSync(join(r.source, 'runner', 'index.ts'), '// stand-in\n'); writeFileSync(join(r.source, 'package.json'), '{}\n');
  const script = (name: string, body: string) => { const path = join(root, name); writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`); chmodSync(path, 0o755); };
  script('node', `echo "node $*" >> "${r.calls}"
if [ "$1" = "--version" ]; then echo v24.1.0; exit 0; fi
while [ $# -gt 0 ]; do [ "$1" = "--home" ] && { mkdir -p "$2"; echo vmr_made_up > "$2/token"; }; shift; done`);
  script('curl', `echo "curl $*" >> "${r.calls}"; exit 22`);
  script('git', 'exit 0');
  script('systemctl', 'exit 0');
  return r;
}

function install(r: ReturnType<typeof rig>, args: string[], env: Record<string, string> = {}) {
  const res = spawnSync('bash', [SCRIPT, '--join', CODE, '--home', r.runnerHome, '--node', join(r.root, 'node'), '--git', join(r.root, 'git'), '--curl', join(r.root, 'curl'),
    '--systemctl', join(r.root, 'systemctl'), '--loginctl', join(r.root, 'no-loginctl'), '--unit-dir', r.units, '--name', 'laptop', ...args],
    { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: r.home, VIBMNGR_ALLOW_ROOT: '1', ...env } });
  return { status: res.status, all: `${res.stdout}${res.stderr}` };
}

test('the installer stops at a sign-in: nothing printed of it, nothing called, nothing written', (t) => {
  const signed = `${USER}:${PASS}@vibmngr.example.com`;
  const cases: { args: string[]; env?: Record<string, string> }[] = [
    { args: ['--server', `https://${signed}`] },
    { args: [`--server=http://${USER}@192.168.1.20:3000/`] },
    { args: [], env: { VIBMNGR_SERVER: `https://${signed}` } },
    { args: ['--server', signed] },
    { args: ['--server', `http://${signed}`] }, // public and plain http: the sign-in is said first, without the address
    { args: ['--server', `https://${signed}`, '--dry-run'] },
  ];
  for (const { args, env } of cases) {
    const r = rig(t);
    const res = install(r, args, env);
    assert.equal(res.status, 1, res.all);
    assert.match(res.all, /^Could not finish: The address of VibMngr has a sign-in in it .*\nWhat to do: Take that part out, .*\n$/);
    assert.doesNotMatch(res.all, SECRETS);
    assert.ok(!existsSync(r.calls), 'neither node nor curl was called');
    assert.ok(!existsSync(r.runnerHome) && !existsSync(r.units), 'nothing was written');
  }
});

test('the installer with an ordinary address, or an "@" later in it, runs to its end', (t) => {
  for (const address of ['https://vibmngr.example.com', 'vibmngr.example.com/team@home']) {
    const r = rig(t);
    const res = install(r, ['--server', address, '--source', r.source]);
    assert.equal(res.status, 0, res.all);
    assert.match(res.all, /Done\./);
    assert.match(readFileSync(join(r.units, 'vibmngr-runner.service'), 'utf8'), /--server "https:\/\/vibmngr\.example\.com/);
  }
});
