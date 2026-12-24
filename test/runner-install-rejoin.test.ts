// A computer whose key VibMngr refuses joins again when the installer is run with a new code; in every other case it
// keeps its key. First install/runner-install.sh with stand-ins (as in test/runner-install.test.ts), then the runner's
// --check-key mode against a test server, and last both together: nothing leaves this computer.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { serve } from '@hono/node-server';
import { createJoinCode } from '../server/engine/machines.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';

const ROOT = resolve(import.meta.dirname, '..');
const SCRIPT = join(ROOT, 'install', 'runner-install.sh');
const CODE = 'JC-SECRET-4821';
const OLD = 'vmr_oldTokenValue';
const NEW = 'vmr_newTokenValue';
const AGAIN = 'VibMngr did not accept the key this computer had, so it joined again.';

function script(path: string, body: string) { writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`); chmodSync(path, 0o755); }

/** A computer that has joined: the token file is there. The stand-in node answers --check-key with FAKE_CHECK (default 0). */
function rig(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'vm-rejoin-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const r = { root, home: join(root, 'home'), runnerHome: join(root, 'home', 'runner'), units: join(root, 'units'), source: join(root, 'src'), calls: join(root, 'calls.txt'), node: join(root, 'node'), git: join(root, 'git'), systemctl: join(root, 'systemctl'), token: join(root, 'home', 'runner', 'token') };
  mkdirSync(r.runnerHome, { recursive: true }); mkdirSync(join(r.source, 'runner'), { recursive: true }); mkdirSync(join(r.source, 'shared'));
  writeFileSync(join(r.source, 'runner', 'index.ts'), '// stand-in\n'); writeFileSync(join(r.source, 'package.json'), '{"type":"module"}\n');
  writeFileSync(r.token, `${OLD}\n`, { mode: 0o600 });
  script(r.node, `if [ "$1" = "--version" ]; then echo v24.1.0; exit 0; fi
echo "node $*" >> "${r.calls}"
home=""; check=0; for a in "$@"; do [ "$a" = "--check-key" ] && check=1; done
while [ $# -gt 0 ]; do case "$1" in --home) home="$2"; shift;; esac; shift; done
if [ "$check" = 1 ]; then echo "check code=\${VIBMNGR_JOIN_CODE-unset}" >> "${r.calls}"; echo "noise ${OLD}"; exit "\${FAKE_CHECK:-0}"; fi
if [ -n "\${VIBMNGR_JOIN_CODE:-}" ]; then
  echo "join token-there=$([ -e "$home/token" ] && echo yes || echo no)" >> "${r.calls}"
  [ -n "\${FAKE_JOIN_FAILS:-}" ] && { echo "The server said no for code ${CODE}" >&2; exit 1; }
  [ -n "\${FAKE_JOIN_SAVES_NOTHING:-}" ] && exit 0
  echo ${NEW} > "$home/token"
fi`);
  script(r.git, 'exit 0');
  script(r.systemctl, `echo "systemctl $*" >> "${r.calls}"`);
  return r;
}
type Rig = ReturnType<typeof rig>;

/** As the line from "Add a machine" runs it: the code in the environment. `code` null: no code at all. */
function run(r: Rig, env: Record<string, string> = {}, more: string[] = [], code: string | null = CODE) {
  const res = spawnSync('bash', [SCRIPT, '--server', 'https://vibmngr.example.com', '--home', r.runnerHome, '--node', r.node, '--git', r.git,
    '--systemctl', r.systemctl, '--unit-dir', r.units, '--source', r.source, '--name', 'laptop', ...more],
    { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: r.home, VIBMNGR_ALLOW_ROOT: '1', ...(code === null ? {} : { VIBMNGR_JOIN_CODE: code }), ...env } });
  const all = `${res.stdout}${res.stderr}`;
  for (const secret of [CODE, OLD, NEW]) assert.ok(!all.includes(secret), `a code or token was printed: ${all}`);
  return { ...res, all };
}
const lines = (r: Rig) => (existsSync(r.calls) ? readFileSync(r.calls, 'utf8').split('\n') : []);
const count = (r: Rig, start: string) => lines(r).filter((l) => l.startsWith(start)).length;
const token = (r: Rig) => readFileSync(r.token, 'utf8').trim();
const noAside = (r: Rig) => assert.deepEqual(readdirSync(r.runnerHome).filter((f) => f.startsWith('token') && f !== 'token'), []);

test('a refused key: it joins again once, has the new token and says so', (t) => {
  const r = rig(t);
  const res = run(r, { FAKE_CHECK: '3' });
  assert.equal(res.status, 0, res.all);
  assert.ok(res.stdout.includes(AGAIN), res.all);
  assert.equal(count(r, 'join '), 1);
  assert.ok(lines(r).includes('join token-there=no'), 'the old token is set aside before the join, as on a first install');
  assert.ok(lines(r).includes('check code=unset'), 'the check runs without the join code');
  assert.ok(lines(r).every((l) => !l.includes(CODE)), 'the code is never in the arguments');
  assert.equal(token(r), NEW);
  assert.equal(statSync(r.token).mode & 0o777, 0o600);
  noAside(r);
  assert.equal(count(r, 'systemctl --user restart'), 1);
});

test('an accepted key: no join, the same token', (t) => {
  const r = rig(t);
  const res = run(r);
  assert.equal(res.status, 0, res.all);
  assert.match(res.stdout, /This machine has joined already\. Keeping its token\./);
  assert.ok(!res.all.includes(AGAIN));
  assert.equal(count(r, 'check '), 1);
  assert.equal(count(r, 'join '), 0);
  assert.equal(token(r), OLD);
});

test('a check that cannot tell: no join, the same token', (t) => {
  for (const exit of ['1', '2', '127']) {
    const r = rig(t);
    const res = run(r, { FAKE_CHECK: exit });
    assert.equal(res.status, 0, res.all);
    assert.match(res.stdout, /Keeping its token\./);
    assert.equal(count(r, 'join '), 0, `exit ${exit}`);
    assert.equal(token(r), OLD);
  }
});

test('a refused key and a join that fails: the old token is back', (t) => {
  for (const failure of ['FAKE_JOIN_FAILS', 'FAKE_JOIN_SAVES_NOTHING']) {
    const r = rig(t);
    const res = run(r, { FAKE_CHECK: '3', [failure]: '1' });
    assert.notEqual(res.status, 0, res.all);
    assert.match(res.stderr, /What to do:.*"Add a machine"/);
    assert.ok(!res.all.includes(AGAIN));
    assert.equal(token(r), OLD);
    noAside(r);
    assert.equal(count(r, 'systemctl'), 0);
  }
});

test('a refused key and no code: it fails and says to make a new line, keeping the token', (t) => {
  const r = rig(t);
  const res = run(r, { FAKE_CHECK: '3' }, [], null);
  assert.notEqual(res.status, 0, res.all);
  assert.match(res.stderr, /does not accept the key/);
  assert.match(res.stderr, /What to do: Make a new line with "Add a machine"/);
  assert.equal(count(r, 'join '), 0);
  assert.equal(token(r), OLD);
  noAside(r);
});

test('without a code a computer that has joined is updated; one that has not is asked for a code', (t) => {
  const r = rig(t);
  const res = run(r, {}, [], null);
  assert.equal(res.status, 0, res.all);
  assert.equal(count(r, 'join '), 0);
  rmSync(r.token);
  const fresh = run(r, {}, [], null);
  assert.notEqual(fresh.status, 0);
  assert.match(fresh.stderr, /no join code/);
});

test('a dry run of a computer that has joined contacts nothing and says when the code is used', (t) => {
  const r = rig(t);
  const res = run(r, { FAKE_CHECK: '3' }, ['--dry-run']);
  assert.equal(res.status, 0, res.all);
  assert.match(res.stdout, /This machine has joined already: the join code is used only if VibMngr refuses the key it has\./);
  assert.deepEqual(lines(r).filter(Boolean), []);
  assert.equal(token(r), OLD);
});

// ---------- the runner's --check-key, and the installer with the real runner, against a test server ----------

/** Runs a program without blocking: the test server answers from this same process. */
function exec(command: string, args: string[], env: Record<string, string>) {
  return new Promise<{ status: number; all: string }>((done) => {
    execFile(command, args, { env: { PATH: process.env.PATH ?? '', ...env }, timeout: 60_000 }, (error, stdout, stderr) => {
      done({ status: error ? (typeof error.code === 'number' ? error.code : -1) : 0, all: `${stdout}${stderr}` });
    });
  });
}

async function server(t: TestContext) {
  const s = setup();
  const http = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => http.once('listening', done));
  t.after(async () => {
    (http as unknown as { closeAllConnections(): void }).closeAllConnections();
    await new Promise<void>((done) => http.close(() => done()));
    s.close();
  });
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const home = mkdtempSync(join(tmpdir(), 'vm-checkkey-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const code = () => createJoinCode(s.db).code;
  const runner = (args: string[], env: Record<string, string> = {}) => exec(process.execPath, [join(ROOT, 'runner', 'index.ts'), '--server', url, '--home', home, ...args], env);
  const revoke = () => { s.db.prepare("DELETE FROM api_tokens WHERE scope='runner'").run(); };
  return { s, url, home, code, runner, revoke };
}
const said = words('runner_token_refused').plain;

test('--check-key: 0 for a good key, 3 for a revoked one and for a locked-out address, and it changes nothing', async (t) => {
  const w = await server(t);
  const joined = await w.runner([], { VIBMNGR_JOIN_CODE: w.code() });
  assert.equal(joined.status, 0, joined.all);
  const key = readFileSync(join(w.home, 'token'), 'utf8').trim();
  const machines = () => JSON.stringify(w.s.db.prepare('SELECT * FROM machines').all());
  const before = machines();

  const good = await w.runner(['--check-key']);
  assert.equal(good.status, 0, good.all);
  assert.equal(machines(), before, 'no hello, no heartbeat: the computer is as it was');

  // A code in the environment or the arguments is not used by the check.
  const unused = w.code();
  const withCode = await w.runner(['--check-key', '--join', unused]);
  assert.equal(withCode.status, 0, withCode.all);
  assert.equal(readFileSync(join(w.home, 'token'), 'utf8').trim(), key);

  w.revoke();
  const revoked = await w.runner(['--check-key']);
  assert.equal(revoked.status, 3, revoked.all);
  assert.ok(revoked.all.includes(said), revoked.all);
  assert.ok(!revoked.all.includes(key));

  const ask = () => fetch(`${w.url}/api/runner/worktrees`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: '{"kept":[]}' });
  let status = 0;
  for (let i = 0; i < 8 && status !== 429; i++) status = (await ask()).status;
  assert.equal(status, 429, 'the address is locked out');
  const locked = await w.runner(['--check-key']);
  assert.equal(locked.status, 3, locked.all);
  assert.ok(!locked.all.includes(key));
});

test('--check-key cannot tell: no token, a server that is away, or another refusal give a different exit code', async (t) => {
  const w = await server(t);
  const none = await w.runner(['--check-key']);
  assert.ok(none.status !== 0 && none.status !== 3, none.all);
  writeFileSync(join(w.home, 'token'), 'vmr_someTokenNobodyMade_0123456789\n');
  const away = await w.runner(['--check-key', '--server', 'http://127.0.0.1:1']);
  assert.ok(away.status !== 0 && away.status !== 3, away.all);
  // A person's token may not use this address: an answer that refuses, but not the key.
  writeFileSync(join(w.home, 'token'), `${await w.s.makeToken('full')}\n`);
  const other = await w.runner(['--check-key']);
  assert.ok(other.status !== 0 && other.status !== 3, other.all);
});

test('the installer with the real runner keeps a good key and joins again when the key was removed', async (t) => {
  const w = await server(t);
  const git = join(w.home, 'git'), systemctl = join(w.home, 'systemctl');
  script(git, 'exit 0'); script(systemctl, 'exit 0');
  const runnerHome = join(w.home, 'runner');
  const install = async () => {
    const code = w.code();
    const res = await exec('bash', [SCRIPT, '--server', w.url, '--home', runnerHome, '--node', process.execPath, '--git', git,
      '--systemctl', systemctl, '--loginctl', systemctl, '--unit-dir', join(w.home, 'units'), '--source', ROOT, '--name', 'laptop'],
      { HOME: w.home, VIBMNGR_ALLOW_ROOT: '1', VIBMNGR_JOIN_CODE: code });
    assert.ok(!res.all.includes(code), res.all);
    return res;
  };
  const key = () => readFileSync(join(runnerHome, 'token'), 'utf8').trim();

  const first = await install();
  assert.equal(first.status, 0, first.all);
  const old = key();
  const again = await install();
  assert.equal(again.status, 0, again.all);
  assert.equal(key(), old);

  w.revoke();
  const rejoined = await install();
  assert.equal(rejoined.status, 0, rejoined.all);
  assert.ok(rejoined.all.includes(AGAIN), rejoined.all);
  assert.notEqual(key(), old);
  assert.ok(![first, again, rejoined].some((r) => r.all.includes(old) || r.all.includes(key())));
  const check = await exec(process.execPath, [join(runnerHome, 'app', 'runner', 'index.ts'), '--server', w.url, '--home', runnerHome, '--check-key'], {});
  assert.equal(check.status, 0, check.all);
});
