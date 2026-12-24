// A computer that cannot clear away the folders of ended attempts says so on its row, until they are gone. A real runner
// against the real server over HTTP, with a clone that git cannot read.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { createWorktree } from '../runner/git.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import type { MachineEntry } from '../shared/machines.ts';
import { MAX_KEPT_ATTEMPTS } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { one, seedProject } from './helpers/engine.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

async function world(t: TestContext) {
  const published: string[] = [];
  const s = setup();
  const publish = s.hub.publish.bind(s.hub);
  s.hub.publish = (m: Parameters<typeof publish>[0]) => { published.push(m.topic); return publish(m); };
  const remote = makeRemote();
  const root = tempDir('vibmngr-leftovers-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const asked: { kept: unknown[]; stuck?: unknown[] }[] = [];
  const net: typeof fetch = async (input, init) => {
    if (new URL(String(input)).pathname === '/api/runner/worktrees') asked.push(JSON.parse(String(init?.body)));
    return fetch(input, init);
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home: join(root, 'runner'), tokenFile: join(root, 'token'), adapter: 'fake', name: 'Test laptop',
    heartbeatMs: 3_600_000, fetch: net, adapters: registryOf([fakeAdapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  const machineId = one<{ id: string }>(s.db, 'SELECT id FROM machines').id;
  seedProject(s.db, machineId, { repoUrl: remote.remote, body: 'Make built.txt.' });
  const runner = new Runner(config);
  t.after(async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(root, { recursive: true, force: true }); s.close();
  });
  const token = readFileSync(config.tokenFile, 'utf8').trim();
  await s.login();

  const row = one<{ id: string; key: string }>(s.db, 'SELECT id, key FROM projects');
  const project = { id: row.id, key: row.key, repo_url: remote.remote, main_branch: 'main' };
  const taskId = one<{ id: string }>(s.db, 'SELECT id FROM tasks').id;
  const home = runner['home'];
  /** An ended attempt of this machine with its folder still here. */
  const ended = async (n: number) => {
    const wt = await createWorktree(home, project, taskId, n);
    s.db.prepare("INSERT INTO attempts (id, task_id, n, machine_id, branch, started_at, ended_at) VALUES (?,?,?,?,?,1,2)").run(`att-${n}`, taskId, n, machineId, wt.branch);
    return wt.dir;
  };
  /** Makes git unable to read the clone, and returns how to mend it. */
  const damage = () => {
    const file = join(home.repoDir(project), '.git', 'config'), before = readFileSync(file);
    appendFileSync(file, '[broken\n');
    return () => writeFileSync(file, before);
  };
  const machine = async (): Promise<MachineEntry> => (await s.call('GET', '/api/machines')).json.machines[0];
  const stored = () => (s.db.prepare("SELECT value FROM settings WHERE key LIKE 'machine_leftovers:%'").get() as { value: string } | undefined)?.value;
  /** Publishes and worktrees requests of one heartbeat. */
  const beat = async () => {
    published.length = 0; asked.length = 0;
    await runner.beat();
    return { published: published.filter((p) => p === 'machines').length, asked: [...asked] };
  };
  const send = (body: unknown) => s.withToken(token, 'POST', '/api/runner/worktrees', body);
  return { s, runner, root, taskId, ended, damage, machine, stored, beat, send, published };
}

test('the row says how many tries could not be cleared, once, until the clone is mended', async (t) => {
  const w = await world(t);
  await w.runner.connect();
  const dirs = [await w.ended(1), await w.ended(2)];
  const mend = w.damage();

  const first = await w.beat();
  assert.equal(first.published, 1);
  assert.equal(first.asked.length, 2);
  const said = (await w.machine()).leftovers!;
  assert.equal(said.code, 'machine_leftovers');
  assert.match(said.plain, /files of 2 finished tries\. No work is lost/);
  assert.match(said.tech, /^2 ended attempts could not be cleared: /);
  assert.ok(said.tech.includes(`${w.taskId}-a1`) && said.tech.includes(`${w.taskId}-a2`));
  // Neither a folder of this computer nor what git said goes to the server.
  for (const text of [JSON.stringify(await w.machine()), w.stored()!]) {
    assert.ok(!text.includes(w.root), text);
    assert.doesNotMatch(text, /fatal|worktrees/);
  }

  const second = await w.beat();
  assert.equal(second.published, 0);
  assert.equal(second.asked.length, 1);
  assert.equal(second.asked[0]!.stuck, undefined);

  mend();
  const third = await w.beat();
  assert.deepEqual(dirs.map((d) => existsSync(d)), [false, false]);
  assert.deepEqual(third.asked.at(-1), { kept: [], stuck: [] });
  assert.equal(third.published, 1);
  assert.equal((await w.machine()).leftovers, undefined);
  assert.equal(w.stored(), undefined);

  assert.deepEqual((await w.beat()).asked, [], 'with no attempt kept and nothing to tell, nothing is asked');
});

test('a folder that went some other way takes the words with it', async (t) => {
  const w = await world(t);
  await w.runner.connect();
  const dir = await w.ended(1);
  w.damage();
  await w.beat();
  assert.match((await w.machine()).leftovers!.plain, /files of a finished try\./);

  rmSync(dir, { recursive: true, force: true });
  await w.beat();
  assert.equal((await w.machine()).leftovers, undefined);
});

test('a new hello clears the words, and the next heartbeat shows them again while the fault stays', async (t) => {
  const w = await world(t);
  await w.runner.connect();
  await w.ended(1);
  w.damage();
  await w.beat();

  w.published.length = 0;
  await w.runner.connect();
  assert.equal((await w.machine()).leftovers, undefined);
  assert.ok(w.published.includes('machines'));

  assert.equal((await w.beat()).published, 1);
  assert.ok((await w.machine()).leftovers);
});

test('nothing stuck: one worktrees request for each heartbeat', async (t) => {
  const w = await world(t);
  await w.runner.connect();
  // A folder the server does not know as ended stays, so each heartbeat asks about it.
  await w.ended(1);
  w.s.db.prepare('DELETE FROM attempts').run();
  for (let i = 0; i < 2; i++) {
    const { asked, published } = await w.beat();
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.stuck, undefined);
    assert.equal(published, 0);
  }
  assert.equal(w.stored(), undefined);
});

test('a request without the list changes nothing, and a bad list breaks nothing', async (t) => {
  const w = await world(t);
  await w.runner.connect();
  const attempt = { project: 'N', task_id: 'N-1', n: 1 };
  assert.equal((await w.send({ kept: [], stuck: [attempt] })).status, 200);
  const before = w.stored();
  for (const body of [{ kept: [] }, { kept: [], stuck: 'all of them' }, { kept: [], stuck: null }]) {
    assert.equal((await w.send(body)).status, 200);
    assert.equal(w.stored(), before);
  }

  assert.equal((await w.send({ kept: [], stuck: [null, 'x', { project: 'N' }, { ...attempt, n: 'two' }, { ...attempt, path: '/secret' }] })).status, 200);
  assert.deepEqual(JSON.parse(w.stored()!), [attempt]);

  const many = Array.from({ length: MAX_KEPT_ATTEMPTS + 5 }, (_, i) => ({ ...attempt, n: i + 1 }));
  assert.equal((await w.send({ kept: [], stuck: many })).status, 200);
  assert.equal(JSON.parse(w.stored()!).length, MAX_KEPT_ATTEMPTS);
  const tech = (await w.machine()).leftovers!.tech;
  assert.match(tech, new RegExp(`a10, and ${MAX_KEPT_ATTEMPTS - 10} more\\.`));
  assert.doesNotMatch(tech, /-a11\b/);

  w.s.db.prepare("UPDATE settings SET value='not json' WHERE key LIKE 'machine_leftovers:%'").run();
  assert.equal((await w.machine()).leftovers, undefined);
  assert.equal((await w.send({ kept: [], stuck: [] })).status, 200);
  assert.equal(w.stored(), undefined);
});

test('the words read for one and for several', () => {
  assert.equal(words('machine_leftovers', { count: 2, attempts: 'N/N-1-a1, N/N-2-a1' }).plain,
    'This computer could not clear away the files of 2 finished tries. No work is lost, but they take up space. The cause is in the log of VibMngr on that computer.');
  assert.equal(words('machine_leftovers', { count: 1, attempts: 'N/N-1-a1' }).tech,
    "1 ended attempt could not be cleared: N/N-1-a1. The cause is in the runner's log on that machine.");
});
