// The live sample project: the fill sets it up, the server's side starts and stops the sample runner, a made-up idea
// arrives every few minutes and reaches merged on the scratch repository, and removal leaves nothing behind.
import { sh } from './helpers/git.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { serve } from '@hono/node-server';
import { sampleIdeas } from '../runner/sample-runner.ts';
import { openData } from '../server/db.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { fillSampleData, recordSampleChoice, removeSampleData } from '../server/engine/sample.ts';
import { addSampleBoard } from '../server/engine/sample-board.ts';
import { addLiveSample, IDEA_COUNT, IDEA_EVERY_MS, LIVE_FOLDER, startLiveSample } from '../server/engine/sample-live.ts';
import type { LiveSample, LiveSampleOptions } from '../server/engine/sample-live.ts';
import { addSampleProjects, readSampleMarker } from '../server/engine/sample-projects.ts';
import { addSampleRuns } from '../server/engine/sample-runs.ts';
import { addSampleTalk } from '../server/engine/sample-talk.ts';
import { all, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const LIVE = 'sample-pocket-notes';
/** A closed port: a runner that is only started and stopped here finds no server. */
const NOWHERE = 'http://127.0.0.1:1';

const tables = (db: DatabaseSync) => all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((t) => t.name);
const counts = (db: DatabaseSync) => Object.fromEntries(tables(db).map((t) => [t, one<{ n: number }>(db, `SELECT count(*) AS n FROM "${t}"`).n]));
const marker = (db: DatabaseSync) => readSampleMarker(db) as ReturnType<typeof readSampleMarker> & { liveMachine: string; liveFolder: string };
const liveProject = (db: DatabaseSync) => one<{ repo_url: string; machine_id: string; main_branch: string }>(db, 'SELECT repo_url, machine_id, main_branch FROM projects WHERE id=?', LIVE);
const ideaTasks = (db: DatabaseSync) => all<{ id: string; stage: string; body: string }>(db, "SELECT id, stage, body FROM tasks WHERE project_id=? AND source='idea' ORDER BY seq", LIVE);

async function until(what: () => boolean, why: string) {
  for (let i = 0; i < 1500 && !what(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(what(), why);
}

/** The server's timer and clock, moved by hand. The clock starts in the past, so nothing is ever dated ahead. */
function hand() {
  const timers = new Set<() => void>();
  let at = Date.now() - 24 * 3_600_000;
  return {
    now: () => at,
    running: () => timers.size,
    every: (run: () => void, ms: number) => { assert.equal(ms, IDEA_EVERY_MS); timers.add(run); return () => { timers.delete(run); }; },
    advance: (ms = IDEA_EVERY_MS) => { at += ms; for (const run of timers) run(); },
  };
}

/** A data folder with the owner signed in and the built-in teams, and a way to start the server's side of the sample. */
async function world(t: TestContext, o: { http?: boolean } = {}) {
  const s = setup();
  await s.login();
  seedPresets(s.db);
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
  const start = (more: Partial<LiveSampleOptions> = {}) => {
    const live = startLiveSample({ db: s.db, dataDir: s.dir, server: url, now: clock.now, every: clock.every, pollMs: 20, workMs: 0, ...more });
    started.push(live);
    return live;
  };
  t.after(async () => { for (const live of started) await live.stop(); await close(); s.close(); });
  const folder = () => join(s.dir, LIVE_FOLDER, marker(s.db).liveFolder);
  return { s, clock, start, folder, url };
}

/** The sample data as a copy filled before there was a live project holds it. */
function fillWithoutLive(db: DatabaseSync, now: number) {
  addSampleProjects(db, now);
  addSampleBoard(db, now);
  addSampleRuns(db, now);
  addSampleTalk(db, now);
}

test('filling makes the live project on a scratch repository and joins its machine', async (t) => {
  const { s, folder } = await world(t);
  assert.equal(fillSampleData(s.db, Date.now()).added, true);

  const { liveMachine, machines } = marker(s.db);
  assert.deepEqual(machines, ['sample-machine', liveMachine], 'removal will find the joined machine');
  const project = liveProject(s.db);
  assert.equal(project.machine_id, liveMachine);
  assert.equal(project.repo_url, join(folder(), 'origin.git'));
  assert.equal(project.main_branch, 'main');
  assert.equal(sh(project.repo_url, 'rev-list', '--count', 'main'), '1');
  assert.deepEqual(all<{ id: string }>(s.db, "SELECT id FROM projects WHERE machine_id='sample-machine' ORDER BY id").map((p) => p.id), ['sample-ledger-api', 'sample-northwind-shop']);
  assert.deepEqual({ ...one<object>(s.db, 'SELECT state, preset_id, goal FROM loops WHERE project_id=?', LIVE) }, { state: 'running', preset_id: 'prototype-crew', goal: 'fast' });
  assert.deepEqual(all<{ machine_id: string }>(s.db, "SELECT machine_id FROM api_tokens WHERE scope='runner'").map((r) => r.machine_id), [liveMachine]);
  assert.equal(statSync(join(folder(), 'home', 'token')).mode & 0o777, 0o600);
  assert.equal(one<{ n: number }>(s.db, "SELECT count(*) AS n FROM settings WHERE key LIKE 'join-code:%'").n, 0, 'the join code is spent');

  const before = counts(s.db);
  assert.equal(addLiveSample(s.db, s.dir, Date.now()), false);
  assert.equal(fillSampleData(s.db, Date.now()).added, false);
  assert.deepEqual(counts(s.db), before);
  assert.equal(readdirSync(join(s.dir, LIVE_FOLDER)).length, 1);
});

test('three ideas become tasks, the first is merged on the scratch repository, and removal leaves nothing', async (t) => {
  const { s, clock, start, folder } = await world(t, { http: true });
  recordSampleChoice(s.db); // stays after a removal, so it is part of what is compared
  const before = counts(s.db);
  const live = start();
  await live.sync();
  assert.equal(live.runner(), undefined, 'nothing runs without sample data');

  assert.equal((await s.call('POST', '/api/sample')).status, 201);
  await live.sync();
  const handle = live.runner()!;
  assert.deepEqual(handle.adapters.kinds(), ['fake'], 'the registry holds the made-up provider only');
  assert.equal(handle.origin, liveProject(s.db).repo_url);
  assert.equal(clock.running(), 1);
  assert.equal(ideaTasks(s.db).length, 0, 'the first idea comes with the first turn of the timer');

  for (let i = 0; i < 3; i++) clock.advance();
  const tasks = ideaTasks(s.db);
  assert.deepEqual(tasks.map((x) => x.body), [sampleIdeas(1), sampleIdeas(2), sampleIdeas(3)]);
  assert.equal(one<{ n: number }>(s.db, "SELECT count(*) AS n FROM ideas WHERE id LIKE 'sample-live-idea-%'").n, 3);

  const first = tasks[0].id;
  await until(() => ideaTasks(s.db)[0].stage === 'merged', 'the first idea was triaged, built, tested and merged');
  assert.match(sh(handle.origin, 'show', `refs/heads/main:changes/${first}.md`), /A made-up change for the sample project\./);
  assert.equal(one<{ state: string }>(s.db, "SELECT state FROM ideas WHERE id='sample-live-idea-1'").state, 'shaped');
  assert.equal(all(s.db, "SELECT 1 FROM jobs WHERE json_extract(result,'$.outcome')='env_failed'").length, 0, 'the runner took every job of the live project');
  assert.equal(all(s.db, "SELECT 1 FROM model_runs WHERE provider_id IS NULL AND model_id NOT LIKE 'fake-%'").length, 0);
  const now = await s.call('GET', `/api/now?since=${new Date().setHours(0, 0, 0, 0)}&project=${LIVE}`);
  assert.equal(now.status, 200);
  assert.ok(now.json.moves.some((m: any) => m.text.plain.startsWith(sampleIdeas(1).replace(/\.$/, ''))), 'the feed shows the team at work on it');

  const scratch = folder();
  const jobs = all<{ id: string }>(s.db, 'SELECT id FROM jobs WHERE project_id=?', LIVE).map((j) => j.id);
  assert.equal((await s.call('DELETE', '/api/sample')).status, 200);
  assert.equal(clock.running(), 0, 'the timer ended with the request');
  assert.equal(live.runner(), undefined);
  await until(() => !existsSync(join(s.dir, LIVE_FOLDER)), 'the scratch folder is gone');
  assert.equal(existsSync(scratch), false);
  for (const id of jobs) assert.equal(existsSync(join(s.dir, 'logs', id)), false);
  assert.deepEqual(counts(s.db), before);
  clock.advance();
  assert.deepEqual(counts(s.db), before, 'nothing arrives after removal');

  // Filled again, it runs again.
  assert.equal((await s.call('POST', '/api/sample')).status, 201);
  await live.sync();
  assert.ok(live.runner());
  assert.equal(clock.running(), 1);
});

test('after a restart the sample runner starts again, with the same machine and repository', async (t) => {
  const { s, clock, start } = await world(t, { http: true });
  fillSampleData(s.db, clock.now());
  const first = start();
  await first.sync();
  const { origin } = first.runner()!;
  await first.stop();
  assert.equal(first.runner(), undefined);
  assert.equal(clock.running(), 0);

  const before = counts(s.db);
  const second = start();
  await second.sync();
  assert.equal(second.runner()!.origin, origin);
  assert.deepEqual(counts(s.db), before, 'nothing is set up a second time');
  clock.advance();
  await until(() => ideaTasks(s.db)[0].stage === 'merged', 'the idea was merged after the restart');
});

test('sample data filled earlier gets its live project when the server starts, once', async (t) => {
  const { s, clock, start } = await world(t);
  fillWithoutLive(s.db, clock.now());
  assert.equal(liveProject(s.db).machine_id, 'sample-machine');

  const live = start();
  await live.sync();
  assert.ok(live.runner());
  assert.equal(liveProject(s.db).machine_id, marker(s.db).liveMachine);
  const before = counts(s.db);
  await live.sync();
  await live.stop();
  await start().sync();
  assert.deepEqual(counts(s.db), before);
});

test('twelve ideas at most, only while the loop runs, and the feed says when they are over', async (t) => {
  const { s, clock, start } = await world(t);
  fillSampleData(s.db, clock.now());
  await start().sync();

  s.db.prepare("UPDATE loops SET state='stopped' WHERE project_id=?").run(LIVE);
  clock.advance();
  assert.equal(ideaTasks(s.db).length, 0);
  s.db.prepare("UPDATE loops SET state='running' WHERE project_id=?").run(LIVE);

  const done = () => all<{ text_plain: string; text_tech: string }>(s.db, "SELECT text_plain, text_tech FROM events WHERE text_code='sample_ideas_done' AND project_id=?", LIVE);
  for (let i = 1; i < IDEA_COUNT; i++) clock.advance();
  assert.equal(done().length, 0);
  for (let i = 0; i < 3; i++) clock.advance();
  assert.deepEqual(ideaTasks(s.db).map((x) => x.body), Array.from({ length: 12 }, (_, i) => sampleIdeas(i + 1)));
  assert.equal(done().length, 1);
  assert.equal(done()[0].text_plain, 'All 12 made-up ideas have arrived, so no new one will come.');
  assert.ok(done()[0].text_tech);
});

test('each turn of the timer raises the made-up usage a little, and it is low again after the reset', async (t) => {
  const { s, clock, start } = await world(t);
  fillSampleData(s.db, clock.now());
  await start().sync();
  const newest = (window: string) => ({ ...one<{ used_pct: number; resets_at: number }>(s.db,
    'SELECT used_pct, resets_at FROM limit_samples WHERE provider_id=\'sample-ai\' AND "window"=? ORDER BY at DESC, rowid DESC LIMIT 1', window) });
  const samples = () => one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM limit_samples').n;

  for (const window of ['five_hour', 'week']) {
    const was = newest(window), had = samples();
    clock.advance();
    assert.equal(samples(), had + 2, 'one figure for each window');
    const is = newest(window);
    assert.equal(is.resets_at, was.resets_at);
    assert.ok(is.used_pct > was.used_pct && is.used_pct - was.used_pct < 5, `${window}: ${was.used_pct} to ${is.used_pct}`);
  }
  const { resets_at } = newest('five_hour');
  clock.advance(resets_at - clock.now());
  assert.ok(newest('five_hour').used_pct < 10, 'low again after the reset');
  assert.ok(newest('five_hour').resets_at > clock.now());
  for (let i = 0; i < 200; i++) clock.advance();
  assert.ok(all<{ used_pct: number }>(s.db, 'SELECT used_pct FROM limit_samples').every((r) => r.used_pct >= 0 && r.used_pct < 100));
});

test('removal while a job is running ends it quietly and takes the folder', async (t) => {
  const { s, clock, start } = await world(t, { http: true });
  const said = [t.mock.method(console, 'error', () => {}), t.mock.method(console, 'warn', () => {})];
  recordSampleChoice(s.db); // stays after a removal, so it is part of what is compared
  const before = counts(s.db);
  fillSampleData(s.db, clock.now());
  const live = start({ workMs: 60_000 });
  await live.sync();
  const { runner } = live.runner()!;
  clock.advance();
  await until(() => all(s.db, "SELECT 1 FROM jobs WHERE state='leased' AND kind='role'").length === 1, 'the product manager is at work');

  assert.equal((await s.call('DELETE', '/api/sample')).status, 200);
  await until(() => !existsSync(join(s.dir, LIVE_FOLDER)), 'the scratch folder is gone');
  await runner.idle();
  assert.deepEqual(said.flatMap((m) => m.mock.calls.map((c) => c.arguments)), [], 'nothing was sent with the removed key');
  assert.deepEqual(counts(s.db), before);
});

test('removal without a server running takes the scratch folder at once', async (t) => {
  const { s } = await world(t);
  recordSampleChoice(s.db); // stays after a removal, so it is part of what is compared
  const before = counts(s.db);
  fillSampleData(s.db, Date.now());
  assert.equal(removeSampleData(s.db), true);
  assert.equal(existsSync(join(s.dir, LIVE_FOLDER)), false);
  assert.deepEqual(counts(s.db), before);
});

const ENTRY = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'index.ts');

const freePort = () => new Promise<number>((done) => {
  const probe = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as AddressInfo;
    probe.close(() => done(port));
  });
});

test('the VibMngr program starts the sample runner each time it starts, and ends when told to', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-live-'));
  const db = openData(dir, () => {});
  let child: ReturnType<typeof spawn> | undefined;
  t.after(() => { child?.kill('SIGKILL'); db.close(); rmSync(dir, { recursive: true, force: true }); });
  fillWithoutLive(db, Date.now());
  const heard = () => db.prepare("SELECT 1 FROM machines WHERE id=? AND state<>'offline' AND last_seen_at>?");

  for (const round of [1, 2]) {
    const from = Date.now() - 1;
    let err = '';
    child = spawn(process.execPath, [ENTRY], {
      cwd: dir, env: { PATH: process.env.PATH ?? '', HOST: '127.0.0.1', PORT: String(await freePort()), VIBMNGR_DATA: dir }, stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr!.on('data', (d) => { err += d; });
    const exited = new Promise<string | number | null>((done) => child!.once('exit', (code, signal) => done(signal ?? code)));
    await until(() => !!marker(db).liveMachine && heard().get(marker(db).liveMachine, from) !== undefined, `the sample runner said hello, start ${round}: ${err}`);
    child.kill('SIGTERM');
    assert.equal(await exited, 'SIGTERM', err);
  }
  assert.equal(all(db, "SELECT 1 FROM machines WHERE id<>'sample-machine'").length, 1, 'the second start used the same machine');
});
