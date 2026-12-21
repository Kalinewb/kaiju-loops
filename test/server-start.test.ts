// Starts the real entry file (server/index.ts) as a child process and checks what the owner sees:
// the listening line, the password help, the commit, and the plain start-up refusals.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PASSWORD_HELP_TEXT } from '../shared/passwordHelp.ts';
import { listenProblem } from '../server/start-errors.ts';
import { sessionDaysNotice } from '../server/auth.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(root, 'server', 'index.ts');
const CLI = join(root, 'server', 'cli.ts');
const version: string = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const WAIT_MS = 20_000;

/** A port nothing listens on right now. */
function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = net.createServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => ok(port));
    });
  });
}

interface Started { child: ChildProcess; out: () => string; err: () => string; exited: Promise<number | null>; listening: Promise<void> }

/** Runs the entry file with a clean environment plus `env`. Always call `stop` (or pass it to t.after). */
function start(dataDir: string, env: Record<string, string>): Started & { stop: () => Promise<void> } {
  const child = spawn(process.execPath, [ENTRY], {
    cwd: dataDir,
    env: { PATH: process.env.PATH ?? '', HOST: '127.0.0.1', VIBMNGR_DATA: dataDir, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', err = '';
  child.stdout!.on('data', (d) => { out += d; });
  child.stderr!.on('data', (d) => { err += d; });
  const exited = new Promise<number | null>((ok) => child.once('exit', (code) => ok(code)));
  const listening = new Promise<void>((ok, fail) => {
    const timer = setTimeout(() => fail(new Error(`no listening line in ${WAIT_MS} ms. stdout: ${out} stderr: ${err}`)), WAIT_MS);
    const look = setInterval(() => { if (/VibMngr listening on http:\/\/\S+/.test(out)) { clearTimeout(timer); clearInterval(look); ok(); } }, 25);
    void exited.then((code) => { clearTimeout(timer); clearInterval(look); fail(new Error(`exited with ${code} before listening. stdout: ${out} stderr: ${err}`)); });
  });
  listening.catch(() => { /* reported where it is awaited */ });
  const stop = async () => { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; } };
  return { child, out: () => out, err: () => err, exited, listening, stop };
}

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-start-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function get(port: number, path: string, init?: RequestInit): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, init);
  return { status: res.status, json: await res.json().catch(() => null) };
}

test('it prints the listening line, and /api/health reports the version and VIBMNGR_COMMIT', async (t) => {
  const port = await freePort();
  const s = start(tempDir(t), { PORT: String(port), VIBMNGR_COMMIT: 'abc123' });
  t.after(s.stop);
  await s.listening;
  assert.match(s.out(), new RegExp(`VibMngr listening on http://127\\.0\\.0\\.1:${port}\\b`));
  const health = await get(port, '/api/health');
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, { ok: true, version, commit: 'abc123' });
});

test('with no password set it prints how to choose one, and says so in /api/auth/status', async (t) => {
  const port = await freePort();
  const s = start(tempDir(t), { PORT: String(port) });
  t.after(s.stop);
  await s.listening;
  await new Promise((r) => setTimeout(r, 100)); // the help follows the listening line
  assert.ok(s.err().includes(`No password is set yet. To choose one:\n${PASSWORD_HELP_TEXT}`), s.err());
  const status = await get(port, '/api/auth/status');
  assert.equal(status.json.passwordSet, false);
});

test('PORT=abc exits 1 with the plain sentence and no stack trace', async (t) => {
  const s = start(tempDir(t), { PORT: 'abc' });
  t.after(s.stop);
  assert.equal(await s.exited, 1);
  assert.ok(s.err().includes(listenProblem('ERR_SOCKET_BAD_PORT', '127.0.0.1', NaN)), s.err());
  assert.match(s.err(), /PORT is not a port number/);
  assert.doesNotMatch(s.err(), /\n\s+at /, 'no stack trace');
});

test('a port that is already in use exits 1 with the plain sentence', async (t) => {
  const holder = net.createServer();
  t.after(() => { holder.close(); });
  const port = await new Promise<number>((ok, fail) => {
    holder.once('error', fail);
    holder.listen(0, '127.0.0.1', () => ok((holder.address() as net.AddressInfo).port));
  });
  const s = start(tempDir(t), { PORT: String(port) });
  t.after(s.stop);
  assert.equal(await s.exited, 1);
  assert.ok(s.err().includes(listenProblem('EADDRINUSE', '127.0.0.1', port)), s.err());
  assert.match(s.err(), /already in use/);
  assert.doesNotMatch(s.err(), /\n\s+at /, 'no stack trace');
});

test('a bad VIBMNGR_SESSION_DAYS prints its notice and the server still starts', async (t) => {
  const port = await freePort();
  const s = start(tempDir(t), { PORT: String(port), VIBMNGR_SESSION_DAYS: 'abc' });
  t.after(s.stop);
  await s.listening;
  const notice = sessionDaysNotice('abc');
  assert.ok(notice);
  assert.ok(s.err().includes(notice), s.err());
  assert.equal((await get(port, '/api/health')).status, 200);
});

test('VIBMNGR_TRUSTED_PROXIES reaches the app: a forwarded outside address over plain http is believed only from a trusted proxy', async (t) => {
  const dir = tempDir(t);
  // The login route needs a password; choose one the way the owner does.
  const set = spawnSync(process.execPath, [CLI, 'set-password'], {
    cwd: dir, encoding: 'utf8', timeout: WAIT_MS,
    env: { PATH: process.env.PATH ?? '', VIBMNGR_DATA: dir, VIBMNGR_NEW_PASSWORD: 'a long enough password' },
  });
  assert.equal(set.status, 0, set.stderr);

  /** One wrong-password login that claims to come from an outside address over plain http. */
  async function attempt(trusted: string | undefined): Promise<number> {
    const port = await freePort();
    const s = start(dir, { PORT: String(port), ...(trusted ? { VIBMNGR_TRUSTED_PROXIES: trusted } : {}) });
    try {
      await s.listening;
      const res = await get(port, '/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '8.8.8.8' },
        body: JSON.stringify({ password: 'not the password' }),
      });
      return res.status;
    } finally { await s.stop(); }
  }

  // Not trusted: the header is ignored, the caller is 127.0.0.1 (home network), so only the password is wrong.
  assert.equal(await attempt(undefined), 401);
  // Trusted: the header is believed, the caller is 8.8.8.8 over plain http, so login is refused.
  assert.equal(await attempt('127.0.0.1'), 403);
});
