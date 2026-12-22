// The sample command runs in its own process. A server that is already running notices its fill or removal with a short
// timer, starts or ends the sample runner and tells the open screens, with no restart. A second connection to the same
// data folder stands for the command: nothing in this process watches it.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { serve } from '@hono/node-server';
import { openData } from '../server/db.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { fillSampleData, removeSampleData } from '../server/engine/sample.ts';
import { addSampleBoard } from '../server/engine/sample-board.ts';
import { addLiveSample, IDEA_EVERY_MS, LIVE_FOLDER, startLiveSample } from '../server/engine/sample-live.ts';
import type { LiveSample, LiveSampleOptions } from '../server/engine/sample-live.ts';
import { addSampleProjects, readSampleMarker } from '../server/engine/sample-projects.ts';
import { addSampleRuns } from '../server/engine/sample-runs.ts';
import { addSampleTalk } from '../server/engine/sample-talk.ts';
import type { StreamMessage } from '../shared/api.ts';
import { all } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const LIVE = 'sample-pocket-notes';
const TOPICS = ['events', 'loops', 'machines', 'plan', 'questions', 'tasks'];
/** A closed port: a runner that is only started and stopped here finds no server. */
const NOWHERE = 'http://127.0.0.1:1';

const marker = (db: DatabaseSync) => readSampleMarker(db) as ReturnType<typeof readSampleMarker> & { liveMachine: string; liveFolder: string };
const ideaTasks = (db: DatabaseSync) => all(db, "SELECT 1 FROM tasks WHERE project_id=? AND source='idea'", LIVE).length;
const liveMachines = (db: DatabaseSync) => all<{ id: string }>(db, "SELECT id FROM machines WHERE id<>'sample-machine'").map((m) => m.id);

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
    ideaTimers: () => ideas.size,
    watchTimers: () => watches.size,
    every: (run: () => void, ms: number) => { assert.equal(ms, IDEA_EVERY_MS); return add(ideas, run); },
    watch: (run: () => void, ms: number) => { assert.equal(ms, 5000); return add(watches, run); },
    idea: () => { at += IDEA_EVERY_MS; for (const run of ideas) run(); },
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
  if (o.http) {
    const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
    await new Promise<void>((done) => server.once('listening', done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = async () => { (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); };
  }
  const started: LiveSample[] = [];
  const clock = hand();
  const told: StreamMessage['topic'][] = [];
  const start = async (more: Partial<LiveSampleOptions> = {}) => {
    const live = startLiveSample({
      db: s.db, dataDir: s.dir, server: url, now: clock.now, every: clock.every, watch: clock.watch,
      publish: (m) => told.push(m.topic), pollMs: 20, workMs: 0, ...more,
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
  /** The topics told since the last time this was asked. */
  const heard = () => told.splice(0).sort();
  const folder = () => join(s.dir, LIVE_FOLDER, marker(s.db).liveFolder);
  return { s, command, clock, start, heard, told, folder };
}

/** The sample data without its live project. */
function fillWithoutLive(db: DatabaseSync, now: number) {
  addSampleProjects(db, now);
  addSampleBoard(db, now);
  addSampleRuns(db, now);
  addSampleTalk(db, now);
}

test('a fill by the command starts the runner at the next look, and the screens are told once', async (t) => {
  const { s, command, clock, start, heard, told, folder } = await world(t);
  const live = await start();
  assert.equal(live.runner(), undefined);
  clock.look();
  assert.deepEqual(heard(), []);

  assert.equal(fillSampleData(command, clock.now()).added, true);
  clock.look();
  await until(() => told.length >= TOPICS.length, 'the screens were told');
  assert.equal(live.runner()!.origin, join(folder(), 'origin.git'));
  assert.equal(clock.ideaTimers(), 1);
  assert.deepEqual(heard(), TOPICS);

  clock.look();
  await live.sync();
  assert.deepEqual(heard(), []);
  assert.equal(liveMachines(s.db).length, 1, 'the server made no second setup');

  await live.stop();
  assert.equal(clock.watchTimers(), 0, 'stop ends the short timer');
});

test('a removal by the command ends the runner quietly at the next look and leaves no folder', async (t) => {
  const { s, command, clock, start, heard, told, folder } = await world(t, { http: true });
  const said = [t.mock.method(console, 'error', () => {}), t.mock.method(console, 'warn', () => {})];
  fillSampleData(command, clock.now());
  const live = await start({ workMs: 60_000 });
  const { runner } = live.runner()!;
  clock.idea();
  await until(() => all(s.db, "SELECT 1 FROM jobs WHERE state='leased' AND kind='role'").length === 1, 'the product manager is at work');
  heard();
  const old = folder();

  assert.equal(removeSampleData(command), true);
  // The runner is still at work here and may write its folder again.
  mkdirSync(join(old, 'home'), { recursive: true });
  writeFileSync(join(old, 'home', 'left-over'), 'x');
  clock.look();
  await until(() => told.length >= TOPICS.length && !existsSync(join(s.dir, LIVE_FOLDER)), 'the runner ended and its folder is gone');
  await runner.idle();
  assert.equal(live.runner(), undefined);
  assert.equal(clock.ideaTimers(), 0);
  assert.deepEqual(heard(), TOPICS);
  assert.deepEqual(said.flatMap((m) => m.mock.calls.map((c) => c.arguments)), [], 'nothing was sent with the removed key');
});

test('a removal and a new fill between two looks swap the runner for one in the new folder', async (t) => {
  const { command, clock, start, heard, told, folder } = await world(t);
  fillSampleData(command, clock.now());
  const live = await start();
  const first = live.runner()!;
  const old = folder();

  removeSampleData(command);
  fillSampleData(command, clock.now());
  assert.notEqual(folder(), old);
  clock.look();
  await until(() => told.length >= TOPICS.length, 'the screens were told');
  assert.notEqual(live.runner(), first);
  assert.equal(live.runner()!.origin, join(folder(), 'origin.git'));
  assert.equal(clock.ideaTimers(), 1);
  assert.deepEqual(heard(), TOPICS);
  await until(() => !existsSync(old), 'the old folder is gone');
  assert.equal(existsSync(folder()), true, 'the new folder stays');
});

test('when the command makes the live setup in the middle of the server making it, only one is left', async (t) => {
  const { s, command, clock } = await world(t);
  fillWithoutLive(s.db, clock.now());
  const exec = s.db.exec.bind(s.db);
  let other: boolean | undefined;
  t.mock.method(s.db, 'exec', (sql: string) => {
    if (sql === 'BEGIN IMMEDIATE' && other === undefined) other = addLiveSample(command, s.dir, clock.now());
    exec(sql);
  });

  assert.equal(addLiveSample(s.db, s.dir, clock.now()), false);
  assert.equal(other, true);
  assert.deepEqual(liveMachines(s.db), [marker(s.db).liveMachine]);
  assert.deepEqual(readdirSync(join(s.dir, LIVE_FOLDER)), [marker(s.db).liveFolder]);
});

test('when the command removes the data in the middle of the server making the live setup, nothing is added', async (t) => {
  const { s, command, clock } = await world(t);
  fillWithoutLive(s.db, clock.now());
  const exec = s.db.exec.bind(s.db);
  let removed: boolean | undefined;
  t.mock.method(s.db, 'exec', (sql: string) => {
    if (sql === 'BEGIN IMMEDIATE' && removed === undefined) removed = removeSampleData(command);
    exec(sql);
  });

  assert.equal(addLiveSample(s.db, s.dir, clock.now()), false);
  assert.equal(removed, true);
  assert.deepEqual(all(s.db, 'SELECT 1 FROM machines'), []);
  assert.equal(existsSync(join(s.dir, LIVE_FOLDER)), false);
});

test('no made-up task arrives while the live project is on another machine', async (t) => {
  const { s, clock, start } = await world(t);
  fillSampleData(s.db, clock.now());
  await start();
  const move = (machine: string) => s.db.prepare('UPDATE projects SET machine_id=? WHERE id=?').run(machine, LIVE);

  move('sample-machine');
  clock.idea();
  assert.equal(ideaTasks(s.db), 0);
  move(marker(s.db).liveMachine);
  clock.idea();
  assert.equal(ideaTasks(s.db), 1);
});

test('a fill or a removal made by the server itself is not told a second time', async (t) => {
  const { s, clock, start, heard } = await world(t);
  const live = await start();
  for (const method of ['POST', 'DELETE']) {
    assert.ok((await s.call(method, '/api/sample')).status < 300);
    clock.look();
    await live.sync();
    assert.deepEqual(heard(), [], method);
  }
});

test('the live setup made at start for data filled earlier is not told as a change', async (t) => {
  const { s, clock, start, heard } = await world(t);
  fillWithoutLive(s.db, clock.now());
  const live = await start();
  assert.ok(marker(s.db).liveMachine);
  clock.look();
  await live.sync();
  assert.deepEqual(heard(), []);
});

test('a removal that finds nothing does not hide a removal by the command', async (t) => {
  const { s, command, clock, start, heard, told } = await world(t);
  fillSampleData(command, clock.now());
  await start();
  removeSampleData(command);
  assert.equal((await s.call('DELETE', '/api/sample')).status, 200);
  clock.look();
  await until(() => told.length >= TOPICS.length, 'the screens were told');
  assert.deepEqual(heard(), TOPICS);
});

test('data that cannot be read is reported once, not at every look', async (t) => {
  const { s, clock, start } = await world(t);
  await start();
  const warned = t.mock.method(console, 'warn', () => {});
  const broken = t.mock.method(s.db, 'prepare', () => { throw new Error('disk I/O error'); });
  for (let i = 0; i < 3; i++) clock.look();
  broken.mock.restore();
  assert.equal(warned.mock.callCount(), 1);
  assert.match(String(warned.mock.calls[0].arguments[0]), /disk I\/O error/);
});
