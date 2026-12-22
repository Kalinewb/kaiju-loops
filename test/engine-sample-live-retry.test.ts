// A start of the live sample that fails is tried again after a pause, until it works, the data is removed or the server
// stops. And a sample project that the owner has moved to a machine of their own keeps that machine and the repository
// address they gave it, after a restart too.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { serve } from '@hono/node-server';
import { openData } from '../server/db.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { fillSampleData, removeSampleData } from '../server/engine/sample.ts';
import { addSampleBoard } from '../server/engine/sample-board.ts';
import { addLiveSample, IDEA_EVERY_MS, LIVE_FOLDER, RETRY_AFTER_MS, startLiveSample } from '../server/engine/sample-live.ts';
import type { LiveSample } from '../server/engine/sample-live.ts';
import { addSampleProjects, readSampleMarker } from '../server/engine/sample-projects.ts';
import { addSampleRuns } from '../server/engine/sample-runs.ts';
import { addSampleTalk } from '../server/engine/sample-talk.ts';
import type { StreamMessage } from '../shared/api.ts';
import { all, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const LIVE = 'sample-pocket-notes';
const TOPICS = ['events', 'loops', 'machines', 'plan', 'questions', 'tasks'];
/** A closed port: a runner that is only started and stopped here finds no server. */
const NOWHERE = 'http://127.0.0.1:1';
const MINE = 'https://example.org/mine.git';

const marker = (db: DatabaseSync) => readSampleMarker(db) as ReturnType<typeof readSampleMarker> & { liveMachine: string; liveFolder: string };
const project = (db: DatabaseSync) => ({ ...one<{ machine_id: string | null; repo_url: string }>(db, 'SELECT machine_id, repo_url FROM projects WHERE id=?', LIVE) });
const liveMachines = (db: DatabaseSync) => all(db, "SELECT 1 FROM machines WHERE id NOT IN ('sample-machine', 'mine')").length;

async function until(what: () => boolean, why: string) {
  for (let i = 0; i < 1500 && !what(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(what(), why);
}

/** Both of the server's timers and its clock, moved by hand. */
function hand() {
  const ideas = new Set<() => void>();
  const watches = new Set<() => void>();
  let at = Date.now() - 24 * 3_600_000;
  const add = (to: Set<() => void>, run: () => void) => { to.add(run); return () => { to.delete(run); }; };
  return {
    now: () => at,
    pass: (ms: number) => { at += ms; },
    ideaTimers: () => ideas.size,
    watchTimers: () => watches.size,
    every: (run: () => void, ms: number) => { assert.equal(ms, IDEA_EVERY_MS); return add(ideas, run); },
    watch: (run: () => void, ms: number) => { assert.equal(ms, 5000); return add(watches, run); },
    look: () => { for (const run of watches) run(); },
  };
}

/** The server's side of the sample with its hand-driven timers, and the command's own connection to the same data. */
async function world(t: TestContext, o: { http?: boolean } = {}) {
  const s = setup();
  await s.login();
  seedPresets(s.db);
  const command = openData(s.dir, () => {}, 'test-fingerprint');
  let url = NOWHERE;
  let close = async () => {};
  let claims = 0;
  if (o.http) {
    const fetch: typeof s.app.fetch = (request, ...rest) => {
      if (request.url.endsWith('/api/runner/claim')) claims++;
      return s.app.fetch(request, ...rest);
    };
    const server = serve({ fetch, port: 0, hostname: '127.0.0.1' });
    await new Promise<void>((done) => server.once('listening', done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); };
  }
  const started: LiveSample[] = [];
  const clock = hand();
  const told: StreamMessage['topic'][] = [];
  const start = async () => {
    const live = startLiveSample({
      db: s.db, dataDir: s.dir, server: url, now: clock.now, every: clock.every, watch: clock.watch,
      publish: (m) => told.push(m.topic), pollMs: 20, workMs: 0,
    });
    started.push(live);
    await live.sync();
    return live;
  };
  t.after(async () => {
    for (const live of started) await live.stop();
    await close();
    command.close();
    s.close();
  });
  const warned = t.mock.method(console, 'warn', () => {});
  /** How often a failure of the live sample was reported. */
  const reports = () => warned.mock.calls.filter((c) => /live sample stopped working/.test(String(c.arguments[0]))).length;
  /** The topics told since the last time this was asked. */
  const heard = () => told.splice(0).sort();
  /**
   * One turn of the short timer, and whether it made a try. A turn reads the data once, to see whether another program
   * changed it; a try reads much more.
   */
  const tries = async () => {
    const reads = t.mock.method(s.db, 'prepare');
    clock.look();
    await new Promise((done) => setImmediate(done));
    const count = reads.mock.callCount();
    reads.mock.restore();
    return count > 1;
  };
  const liveDir = join(s.dir, LIVE_FOLDER);
  const folder = () => join(liveDir, marker(s.db).liveFolder);
  /** A file where the folder of the live sample belongs, so that no setup can be made until it is gone. */
  const block = () => writeFileSync(liveDir, 'in the way');
  const unblock = () => rmSync(liveDir);
  return { s, command, clock, start, heard, told, reports, tries, liveDir, folder, block, unblock, claims: () => claims };
}

/** The sample data without its live project. */
function fillWithoutLive(db: DatabaseSync, now: number) {
  addSampleProjects(db, now);
  addSampleBoard(db, now);
  addSampleRuns(db, now);
  addSampleTalk(db, now);
}

/** The owner moves the sample project to a machine and a repository of their own. */
function moveToMine(db: DatabaseSync) {
  db.prepare("INSERT OR IGNORE INTO machines (id, name) VALUES ('mine', 'My machine')").run();
  db.prepare("UPDATE projects SET machine_id='mine', repo_url=? WHERE id=?").run(MINE, LIVE);
}

test('a failed first start is tried again after the pause, reported once, and told once when it works', async (t) => {
  const { s, clock, start, heard, told, reports, tries, folder, block, unblock } = await world(t);
  assert.equal(RETRY_AFTER_MS, 60_000);
  fillWithoutLive(s.db, clock.now());
  block();
  const live = await start();
  assert.equal(live.runner(), undefined);
  assert.equal(reports(), 1);

  clock.pass(RETRY_AFTER_MS - 1);
  assert.equal(await tries(), false, 'no try before the pause is over');
  clock.pass(1);
  assert.equal(await tries(), true, 'a try once the pause is over');
  assert.equal(await tries(), false, 'the pause starts again after a failed try');
  clock.pass(RETRY_AFTER_MS);
  assert.equal(await tries(), true);
  assert.equal(reports(), 1, 'one report for the whole run of failures');
  assert.deepEqual(heard(), []);

  unblock();
  clock.pass(RETRY_AFTER_MS);
  for (let i = 0; i < 3; i++) clock.look();
  await until(() => live.runner() !== undefined && told.length >= TOPICS.length, 'the live sample started');
  const runner = live.runner();
  assert.equal(runner!.origin, join(folder(), 'origin.git'));
  assert.equal(project(s.db).repo_url, runner!.origin);

  clock.pass(RETRY_AFTER_MS);
  clock.look();
  await live.sync();
  assert.equal(live.runner(), runner, 'no second runner');
  assert.equal(clock.ideaTimers(), 1);
  assert.equal(liveMachines(s.db), 1);
  assert.deepEqual(heard(), TOPICS, 'one round of topics');
});

test('a new run of failures is reported again', async (t) => {
  const { s, clock, start, reports, folder, block, unblock } = await world(t);
  fillWithoutLive(s.db, clock.now());
  block();
  const live = await start();
  unblock();
  await live.sync();
  assert.ok(live.runner());

  // The setup loses its key, and the folder of the next one cannot be made.
  rmSync(join(folder(), 'home', 'token'));
  rmSync(join(s.dir, LIVE_FOLDER), { recursive: true });
  block();
  await live.sync();
  assert.equal(reports(), 2);
});

test('a fill by the command that cannot start is told as a change, and again when a later try works', async (t) => {
  const { command, clock, start, heard, told, reports, block, unblock } = await world(t);
  const live = await start();
  block();
  fillSampleData(command, clock.now());
  clock.look();
  await until(() => told.length >= TOPICS.length, 'the screens were told of the data');
  assert.deepEqual(heard(), TOPICS);
  assert.equal(live.runner(), undefined);
  assert.equal(reports(), 1);

  unblock();
  clock.pass(RETRY_AFTER_MS);
  clock.look();
  await until(() => live.runner() !== undefined && told.length >= TOPICS.length, 'the live sample started');
  assert.deepEqual(heard(), TOPICS);
});

test('a try that fails after its runner has started ends that runner', async (t) => {
  const { s, command, clock, start, heard, told, reports, claims } = await world(t, { http: true });
  fillSampleData(command, clock.now());
  const prepare = s.db.prepare.bind(s.db);
  const full = t.mock.method(s.db, 'prepare', (sql: string) => {
    if (sql.startsWith('UPDATE projects SET repo_url=?')) throw new Error('database or disk is full');
    return prepare(sql);
  });
  const live = await start();
  full.mock.restore();
  assert.equal(live.runner(), undefined);
  assert.equal(reports(), 1);
  const asked = claims();
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(claims(), asked, 'nothing is left asking for work');

  clock.pass(RETRY_AFTER_MS);
  clock.look();
  await until(() => live.runner() !== undefined && told.length >= TOPICS.length, 'the live sample started');
  assert.deepEqual(heard(), TOPICS);
  assert.equal(clock.ideaTimers(), 1);
});

test('a removal by the server ends the trying', async (t) => {
  const { s, clock, start, heard, tries, liveDir, block, unblock } = await world(t);
  fillWithoutLive(s.db, clock.now());
  block();
  const live = await start();

  assert.equal(removeSampleData(s.db), true);
  await live.sync();
  unblock();
  clock.pass(RETRY_AFTER_MS);
  assert.equal(await tries(), false);
  assert.equal(live.runner(), undefined);
  assert.equal(existsSync(liveDir), false);
  assert.deepEqual(heard(), [], 'the server tells its own removal');
});

test('a removal by the command ends the trying', async (t) => {
  const { s, command, clock, start, heard, told, tries, liveDir, block, unblock } = await world(t);
  fillWithoutLive(s.db, clock.now());
  block();
  const live = await start();

  assert.equal(removeSampleData(command), true);
  unblock();
  clock.look();
  await until(() => told.length >= TOPICS.length, 'the screens were told');
  await live.sync();
  assert.deepEqual(heard(), TOPICS, 'one round of topics');
  clock.pass(RETRY_AFTER_MS);
  assert.equal(await tries(), false);
  assert.equal(live.runner(), undefined);
  assert.equal(existsSync(liveDir), false);
});

test('stop() ends the trying, also a try that is already waiting', async (t) => {
  const { s, clock, start, heard, liveDir, block, unblock } = await world(t);
  fillWithoutLive(s.db, clock.now());
  block();
  const live = await start();

  unblock();
  clock.pass(RETRY_AFTER_MS);
  clock.look();
  await live.stop();
  assert.equal(clock.watchTimers(), 0);
  assert.equal(live.runner(), undefined);
  assert.equal(existsSync(liveDir), false);
  assert.deepEqual(heard(), []);
});

test('a restart leaves the machine and the address the owner chose, with the setup intact and with its key lost', async (t) => {
  const { s, clock, start, liveDir, folder } = await world(t);
  fillSampleData(s.db, clock.now());
  await (await start()).stop();
  moveToMine(s.db);
  const mine = { machine_id: 'mine', repo_url: MINE };

  const intact = await start();
  assert.ok(intact.runner(), 'the setup is still there');
  assert.deepEqual(project(s.db), mine);
  await intact.stop();

  const before = marker(s.db);
  rmSync(join(folder(), 'home', 'token'));
  assert.equal(addLiveSample(s.db, s.dir, clock.now()), false);
  const lost = await start();
  assert.equal(lost.runner(), undefined);
  assert.deepEqual(project(s.db), mine);
  assert.deepEqual(marker(s.db), before);
  assert.equal(liveMachines(s.db), 1, 'no other machine joined');
  assert.deepEqual(readdirSync(liveDir), [before.liveFolder], 'no folder is left behind');
});

test('an address the owner gave a project without a machine is not overwritten by a start', async (t) => {
  const { s, clock, start } = await world(t);
  fillSampleData(s.db, clock.now());
  s.db.prepare('UPDATE projects SET machine_id=NULL, repo_url=? WHERE id=?').run(MINE, LIVE);
  assert.ok((await start()).runner());
  assert.deepEqual(project(s.db), { machine_id: null, repo_url: MINE });
});

test('no setup is made for a project on a machine of the owner, also when it moves there while one is being made', async (t) => {
  const { s, command, clock, liveDir } = await world(t);
  fillWithoutLive(s.db, clock.now());
  const exec = s.db.exec.bind(s.db);
  let moved = false;
  t.mock.method(s.db, 'exec', (sql: string) => {
    if (sql === 'BEGIN IMMEDIATE' && !moved) { moved = true; moveToMine(command); }
    exec(sql);
  });

  assert.equal(addLiveSample(s.db, s.dir, clock.now()), false);
  assert.equal(moved, true);
  assert.deepEqual(project(s.db), { machine_id: 'mine', repo_url: MINE });
  assert.equal(liveMachines(s.db), 0);
  assert.equal(existsSync(liveDir), false, 'the repository made for it is taken away again');

  assert.equal(addLiveSample(s.db, s.dir, clock.now()), false);
  assert.equal(existsSync(liveDir), false);
});

test('a project with no machine is still made live', async (t) => {
  const { s, clock } = await world(t);
  fillWithoutLive(s.db, clock.now());
  s.db.prepare('UPDATE projects SET machine_id=NULL WHERE id=?').run(LIVE);
  assert.equal(addLiveSample(s.db, s.dir, clock.now()), true);
  assert.equal(project(s.db).machine_id, marker(s.db).liveMachine);
});
