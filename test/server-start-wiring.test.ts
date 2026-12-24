// Starts the real entry file (server/index.ts) as a child process and checks what it has to hook up at start: the
// built-in teams, the daily copies (at start, every hour, and in /api/backups) and the sweep for lost jobs.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openDb } from '../server/db.ts';
import { claimWork } from '../server/engine/claim.ts';
import { getJob } from '../server/engine/jobs.ts';
import { BUILTIN_PRESETS } from '../shared/presets.ts';
import { all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(root, 'server', 'index.ts');
const CLI = join(root, 'server', 'cli.ts');
const SHORT_HOUR = pathToFileURL(join(root, 'test', 'helpers', 'short-hourly-interval.ts')).href;
const PASSWORD = 'a long enough password';
const WAIT_MS = 20_000;
const COPY_NAME = /^vibmngr-\d{4}-\d{2}-\d{2}(-\d+)?\.db$/;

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

/** Asks again until `look` gives something, and fails after the deadline. */
async function until<T>(what: string, look: () => T | Promise<T>, told: () => string = () => ''): Promise<NonNullable<T>> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const found = await look();
    if (found) return found;
    if (Date.now() > deadline) assert.fail(`not seen in ${WAIT_MS} ms: ${what}. ${told()}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/**
 * A fresh data folder whose password was chosen with set-password, so that the start adds no sample data. `stopAll`
 * holds what must end before the folder is removed.
 */
function freshData(t: TestContext): { dir: string; stopAll: (() => unknown)[] } {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-wiring-'));
  const stopAll: (() => unknown)[] = [];
  t.after(async () => {
    for (const stop of stopAll) await stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const set = spawnSync(process.execPath, [CLI, 'set-password'], {
    cwd: dir, encoding: 'utf8', timeout: WAIT_MS,
    env: { PATH: process.env.PATH ?? '', VIBMNGR_DATA: dir, VIBMNGR_NEW_PASSWORD: PASSWORD },
  });
  assert.equal(set.status, 0, set.stderr);
  return { dir, stopAll };
}

/** Runs the entry file on a free loopback port and waits until it listens. It is killed when the test ends. */
async function start(data: ReturnType<typeof freshData>, env: Record<string, string> = {}, nodeArgs: string[] = []) {
  const port = await freePort();
  const child = spawn(process.execPath, [...nodeArgs, ENTRY], {
    cwd: data.dir,
    env: { PATH: process.env.PATH ?? '', HOST: '127.0.0.1', PORT: String(port), VIBMNGR_DATA: data.dir, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const exited = new Promise((ok) => child.once('exit', ok));
  data.stopAll.push(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; } });
  const told = () => `stdout: ${out} stderr: ${err}`;
  await until('the listening line', () => {
    assert.equal(child.exitCode, null, `exited before listening. ${told()}`);
    return out.includes('VibMngr listening on');
  }, told);
  return { url: `http://127.0.0.1:${port}`, told };
}

const dailyNames = (dir: string): string[] => {
  const folder = join(dir, 'daily-copies');
  return existsSync(folder) ? readdirSync(folder).filter((n) => COPY_NAME.test(n)) : [];
};

test('a started server adds the built-in teams, marks a lost job, and keeps and lists its copies', async (t) => {
  const data = freshData(t);
  const db = openDb(join(data.dir, 'vibmngr.db'));
  data.stopAll.push(() => db.close());
  const teams = () => all<{ id: string }>(db, 'SELECT id FROM presets WHERE builtin=1 ORDER BY id').map((r) => r.id);
  assert.deepEqual(teams(), [], 'only the start adds them');

  // A job leased ten minutes ago, by a server that is no longer running: its lease has run out. It is marked as putting a
  // safety copy back marks it (lease_until 0), which the sweep ends at once; any other gets a lease length to be heard
  // first (engine-lease-restart).
  const c = clock(Date.now() - 10 * 60_000);
  const machine = joinMachine(db, 'Laptop', c.now);
  seedProject(db, machine.machine_id);
  const job = claimWork(makeCtx(db, c), machine.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
  db.prepare('UPDATE jobs SET lease_until=0 WHERE id=?').run(job.id);
  assert.equal(getJob(db, job.id)!.state, 'leased');
  assert.ok(getJob(db, job.id)!.lease_until! < Date.now());

  const s = await start(data, { VIBMNGR_SESSION_DAYS: '1' });
  assert.deepEqual(teams(), BUILTIN_PRESETS.map((p) => p.id).sort());
  await until('the job marked lost', () => getJob(db, job.id)!.state === 'lost', s.told);
  const [copy] = await until('a daily copy', () => { const names = dailyNames(data.dir); return names.length ? names : null; }, s.told);

  const login = await fetch(`${s.url}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }),
  });
  assert.equal(login.status, 200, await login.text());
  const set = login.headers.get('set-cookie') ?? '';
  assert.match(set, /; Max-Age=86400(;|$)/);
  const headers = { cookie: set.split(';')[0], 'content-type': 'application/json' };
  const backups = async (): Promise<{ daily: { name: string }[]; manual: { name: string }[] }> => {
    const res = await fetch(`${s.url}/api/backups`, { headers });
    assert.equal(res.status, 200);
    return res.json() as any;
  };

  assert.deepEqual((await backups()).daily.map((d) => d.name), [copy]);
  const made = await fetch(`${s.url}/api/backups`, { method: 'POST', headers });
  assert.equal(made.status, 201);
  const { name } = await made.json() as { name: string };
  assert.deepEqual((await backups()).manual.map((m) => m.name), [name]);
});

test('a started server still takes the finished report of a job whose lease ran out while it was off', async (t) => {
  const data = freshData(t);
  const db = openDb(join(data.dir, 'vibmngr.db'));
  data.stopAll.push(() => db.close());
  const c = clock(Date.now() - 10 * 60_000);
  const machine = joinMachine(db, 'Laptop', c.now);
  seedProject(db, machine.machine_id);
  const job = claimWork(makeCtx(db, c), machine.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
  const ranOut = getJob(db, job.id)!.lease_until!;
  assert.ok(ranOut > 0 && ranOut < Date.now(), 'an ordinary lease that has run out');

  const s = await start(data);
  // The listening line is printed just before the sweeper starts, so its write may still be on the way.
  await until('the lease given more time', () => getJob(db, job.id)!.lease_until! > Date.now(), s.told);
  assert.equal(getJob(db, job.id)!.state, 'leased');
  assert.ok(getJob(db, job.id)!.lease_until! > Date.now());

  const res = await fetch(`${s.url}/api/runner/jobs/${job.id}/finish`, {
    method: 'POST', headers: { authorization: `Bearer ${machine.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ result: { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] } }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, ignored: false });
  assert.equal(getJob(db, job.id)!.state, 'done');
  const { stage } = one<{ stage: string }>(db, "SELECT stage FROM tasks WHERE id='N-1'");
  assert.ok(stage !== 'building' && stage !== 'ready', `the task moved on, not ${stage}`);
});

test('a started server makes a new daily copy from its hourly timer', async (t) => {
  const data = freshData(t);
  const s = await start(data, {}, ['--import', SHORT_HOUR]);
  await until('the first daily copy', () => dailyNames(data.dir).length > 0, s.told);
  for (const name of dailyNames(data.dir)) rmSync(join(data.dir, 'daily-copies', name));
  await until('a new daily copy', () => dailyNames(data.dir).length > 0, s.told);
});
