// The first start of a data folder: an installation that already has a password gets the sample data once, a new one
// stays empty, and sample data that was taken away never comes back by itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { openData } from '../server/db.ts';
import { Auth } from '../server/auth.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { fillOnFirstStart, removeSampleData, sampleIsPresent } from '../server/engine/sample.ts';
import { all, joinMachine, one, seedProject } from './helpers/engine.ts';
import { PASSWORD, setup } from './helpers/server.ts';

const NOW = new Date(2031, 4, 14, 12, 0).getTime();
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const recorded = (db: DatabaseSync) => all<{ value: string }>(db, "SELECT value FROM settings WHERE key='sample_first_start'").map((r) => r.value);
const projects = (db: DatabaseSync) => one<{ n: number }>(db, 'SELECT count(*) AS n FROM projects').n;
const fill = (db: DatabaseSync, hasPassword = true) => fillOnFirstStart(db, { hasPassword, now: NOW });

/** A server's data with the built-in teams, as at a start. */
function world(t: TestContext, password?: null) {
  const s = setup({ password, app: { now: () => NOW } });
  t.after(s.close);
  seedPresets(s.db);
  return s;
}

test('a first start with a password fills the sample data, and the screens have something to show', async (t) => {
  const s = world(t);
  assert.deepEqual(recorded(s.db), []);
  assert.equal(fill(s.db), true);
  assert.deepEqual(recorded(s.db), ['1']);
  await s.login();
  const get = async (path: string) => {
    const r = await s.call('GET', path);
    assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.json)}`);
    return r.json;
  };
  const now = await get(`/api/now?since=${new Date(NOW).setHours(0, 0, 0, 0)}`);
  assert.equal(now.projects, 3);
  assert.ok(now.cards.length > 0);
  assert.ok((await get('/api/plan')).goals.length > 0);
  assert.ok((await get('/api/queue')).tasks.length > 0);
  assert.ok((await get('/api/insights')).data.merged.total > 0);
});

test('a second start adds nothing', (t) => {
  const s = world(t);
  assert.equal(fill(s.db), true);
  const tasks = () => one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM tasks').n;
  const before = tasks();
  assert.equal(fill(s.db), false);
  assert.deepEqual([projects(s.db), tasks()], [3, before]);
});

test('sample data that was removed does not come back at the next start', (t) => {
  const s = world(t);
  fill(s.db);
  assert.equal(removeSampleData(s.db), true);
  assert.equal(fill(s.db), false);
  assert.equal(sampleIsPresent(s.db), false);
  assert.equal(projects(s.db), 0);
});

test('removing sample data that was there without a record keeps it away', (t) => {
  const s = world(t);
  fill(s.db);
  s.db.prepare("DELETE FROM settings WHERE key='sample_first_start'").run();
  assert.equal(removeSampleData(s.db), true);
  assert.deepEqual(recorded(s.db), ['1']);
  assert.equal(fill(s.db), false);
  assert.equal(projects(s.db), 0);
});

test('a new installation stays empty, also after a password is chosen later', (t) => {
  const s = world(t, null);
  assert.equal(fill(s.db, s.auth.hasPassword()), false);
  assert.deepEqual(recorded(s.db), ['1']);
  s.auth.setPassword(PASSWORD);
  assert.equal(fill(s.db, s.auth.hasPassword()), false);
  assert.equal(projects(s.db), 0);
});

test('a fill that fails is said in plain words, not recorded, and tried again at the next start', (t) => {
  const s = world(t);
  const said = t.mock.method(console, 'error', () => {});
  const failing = () => { throw new Error('the disk is full'); };
  assert.equal(fillOnFirstStart(s.db, { hasPassword: true, now: NOW, fill: failing }), false);
  assert.deepEqual(said.mock.calls.map((c) => c.arguments), [['The sample data could not be added, so VibMngr will try again at its next start.\nDetails: the disk is full']]);
  assert.deepEqual(recorded(s.db), []);
  assert.equal(fill(s.db), true);
  assert.equal(projects(s.db), 3);
});

test("the owner's own project is left as it was", (t) => {
  const s = world(t);
  seedProject(s.db, joinMachine(s.db).machine_id);
  const own = () => [
    all(s.db, "SELECT * FROM projects WHERE id='p1'"),
    all(s.db, "SELECT * FROM tasks WHERE project_id='p1' ORDER BY id"),
  ];
  const before = own();
  assert.equal(fill(s.db), true);
  assert.deepEqual(own(), before);
  assert.equal(projects(s.db), 4);
});

const environment = (dir: string, more: Record<string, string>) => ({ PATH: process.env.PATH ?? '', HOST: '127.0.0.1', VIBMNGR_DATA: dir, ...more });

const freePort = () => new Promise<number>((done) => {
  const probe = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as net.AddressInfo;
    probe.close(() => done(port));
  });
});

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-first-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Starts the real program, waits for its listening line, and ends it. */
async function startOnce(dir: string): Promise<void> {
  const child = spawn(process.execPath, [join(root, 'server', 'index.ts')], {
    cwd: dir, env: environment(dir, { PORT: String(await freePort()) }), stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', err = '';
  child.stderr!.on('data', (d) => { err += d; });
  const exited = new Promise((done) => child.once('exit', done));
  try {
    await new Promise<void>((ok, fail) => {
      const timer = setTimeout(() => fail(new Error(`no listening line. stdout: ${out} stderr: ${err}`)), 20_000);
      child.stdout!.on('data', (d) => {
        out += d;
        if (out.includes('VibMngr listening on')) { clearTimeout(timer); ok(); }
      });
      void exited.then((code) => { clearTimeout(timer); fail(new Error(`exited with ${code} before listening: ${err}`)); });
    });
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
}

/** Reads the data after the program has ended. */
function reopen<T>(dir: string, read: (db: DatabaseSync) => T): T {
  const db = openData(dir, () => {});
  try { return read(db); } finally { db.close(); }
}

test('the program fills a data folder that an earlier version left with a password', async (t) => {
  const dir = tempDir(t);
  reopen(dir, (db) => new Auth(db).setPassword(PASSWORD));
  await startOnce(dir);
  reopen(dir, (db) => {
    assert.equal(sampleIsPresent(db), true);
    assert.equal(projects(db), 3);
    assert.deepEqual(recorded(db), ['1']);
  });
});

test('a new installation that chose its password before the first start stays empty', async (t) => {
  const dir = tempDir(t);
  const set = spawnSync(process.execPath, [join(root, 'server', 'cli.ts'), 'set-password'], {
    cwd: dir, encoding: 'utf8', timeout: 20_000, env: environment(dir, { VIBMNGR_NEW_PASSWORD: PASSWORD }),
  });
  assert.equal(set.status, 0, set.stderr);
  await startOnce(dir);
  reopen(dir, (db) => {
    assert.equal(sampleIsPresent(db), false);
    assert.equal(projects(db), 0);
    assert.deepEqual(recorded(db), ['1']);
  });
});
