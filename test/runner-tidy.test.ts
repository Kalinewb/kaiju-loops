// The runner tidies up: one folder or clone that cannot be dealt with does not stop the rest, old kept attempts are
// removed once a day while it runs, and what a killed runner left is gone at the next start. The server is real (over HTTP).
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createJoinCode } from '../server/engine/machines.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { KEEP_ATTEMPTS_MS, RunnerHome, createWorktree, pruneAllAttemptRefs } from '../runner/git.ts';
import { makeRemote, sh, tempDir } from './helpers/git.ts';
import { one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const HOUR = 60 * 60 * 1000;

async function world(t: TestContext) {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const calls: string[] = [];
  const net: typeof fetch = async (input, init) => { calls.push(new URL(String(input)).pathname.replace('/api/runner/', '')); return fetch(input, init); };
  const clock = { ahead: 0, start: Date.now() };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: fakeAdapter.kind, name: 'Test laptop', pollMs: 20, fetch: net,
    adapters: registryOf([fakeAdapter]), sandbox: { available: () => false, allowUnsandboxed: true }, now: () => clock.start + clock.ahead,
  };
  await joinServer(config, createJoinCode(s.db).code);
  const machineId = one<{ id: string }>(s.db, 'SELECT id FROM machines').id;
  const runner = new Runner(config);
  const said: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { said.push(args.join(' ')); });
  t.after(async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  });
  /** A bare clone of the remote as the project's clone. */
  const bareClone = (key: string) => { const repo = join(home, 'repos', key); sh(home, 'clone', '-q', '--bare', remote.remote, repo); return repo; };
  /** Starts the loop and waits for its first claim: the tidying of the start is over by then. */
  const started = async () => {
    runner.begin();
    const end = Date.now() + 10_000;
    while (!calls.includes('claim')) { assert.ok(Date.now() < end, 'timed out waiting for the first claim'); await new Promise((r) => setTimeout(r, 5)); }
  };
  return { s, runner, home, remote, machineId, clock, said, bareClone, started };
}

const attemptRefs = (repo: string) => sh(repo, 'for-each-ref', '--format=%(refname)', 'refs/attempts').split('\n').filter(Boolean);

test('an attempt that cannot be removed does not stop the next one, and is said once', async (t) => {
  const w = await world(t);
  seedProject(w.s.db, w.machineId, { repoUrl: w.remote.remote });
  w.s.db.prepare("INSERT INTO projects (id, key, name, repo_url, machine_id, stage, created_at) VALUES ('p2','P','Plum',?,?,'development',0)").run(w.remote.remote, w.machineId);
  w.s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, body, stage, stage_since, priority, kind, checks, files, created_at, updated_at) VALUES ('P-1','p2',1,'Task','','ready',0,'medium','feature',?,'[]',0,0)").run(JSON.stringify([{ cmd: 'test -f built.txt', expect: 'exit0' }]));
  const home = new RunnerHome(w.home);
  const made = [];
  for (const [id, key, taskId] of [['p1', 'N', 'N-1'], ['p2', 'P', 'P-1']] as const) {
    w.s.db.prepare('INSERT INTO attempts (id, task_id, n, started_at, ended_at, machine_id) VALUES (?,?,1,0,1,?)').run(`a-${id}`, taskId, w.machineId);
    const tree = await createWorktree(home, { id, key, repo_url: w.remote.remote, main_branch: 'main' }, taskId, 1);
    writeFileSync(join(tree.dir, 'built.txt'), 'built\n');
    sh(tree.dir, 'add', 'built.txt'); sh(tree.dir, 'commit', '-q', '-m', 'Built');
    made.push({ dir: tree.dir, head: sh(tree.dir, 'rev-parse', 'HEAD'), repo: home.repoDir({ key }) });
  }
  const [first, second] = made;
  writeFileSync(join(first.repo, '.git', 'refs', 'attempts'), 'damaged\n'); // no attempt can be kept in this clone

  await w.runner.beat();
  assert.equal(existsSync(second.dir), false);
  const [kept] = attemptRefs(second.repo);
  assert.match(kept, /^refs\/attempts\/P-1\/\d+$/);
  assert.equal(sh(second.repo, 'rev-parse', kept), second.head);
  await w.runner.beat(); await w.runner.beat();
  assert.equal(existsSync(first.dir), true);
  assert.equal(w.said.length, 1, w.said.join('\n'));
  assert.match(w.said[0], /task N-1, attempt 1 \(project N\): git update-ref failed/);

  rmSync(join(first.repo, '.git', 'refs', 'attempts'));
  await w.runner.beat();
  assert.equal(existsSync(first.dir), false, 'it is tried again');
});

test('a damaged clone between two good ones does not stop the pruning of either', async (t) => {
  const w = await world(t);
  const repos = ['A', 'B', 'C'].map(w.bareClone);
  const old = `refs/attempts/N-1/${w.clock.start - KEEP_ATTEMPTS_MS - HOUR}`;
  for (const repo of repos) sh(repo, 'update-ref', old, w.remote.seed);
  const config = readFileSync(join(repos[1], 'config'), 'utf8');
  writeFileSync(join(repos[1], 'config'), '[broken\n');
  assert.deepEqual(await pruneAllAttemptRefs(new RunnerHome(w.home), w.clock.start), [old, old]);
  writeFileSync(join(repos[1], 'config'), config);
  assert.deepEqual(repos.map(attemptRefs), [[], [old], []]);
  assert.equal(w.said.length, 1, w.said.join('\n'));
  assert.match(w.said[0], /project B: /);
});

test('a running runner prunes again after 24 hours, not before, and only once', async (t) => {
  const w = await world(t);
  const repo = w.bareClone('N');
  await w.started();
  const at = (ms: number) => `refs/attempts/N-1/${ms}`;
  const old = at(w.clock.start - KEEP_ATTEMPTS_MS - HOUR);
  const turnsOld = at(w.clock.start - KEEP_ATTEMPTS_MS + 23.5 * HOUR);
  for (const ref of [old, turnsOld]) sh(repo, 'update-ref', ref, w.remote.seed);
  w.clock.ahead = 23 * HOUR;
  await w.runner.beat();
  assert.deepEqual(attemptRefs(repo), [old, turnsOld]);
  w.clock.ahead = 24 * HOUR;
  await w.runner.beat();
  assert.deepEqual(attemptRefs(repo), []);
  sh(repo, 'update-ref', old, w.remote.seed);
  await w.runner.beat();
  assert.deepEqual(attemptRefs(repo), [old]);
});

test('at the start the leftovers of a killed runner go, and everything else stays', async (t) => {
  const w = await world(t);
  const home = new RunnerHome(w.home);
  const project = { id: 'p1', key: 'N', repo_url: w.remote.remote, main_branch: 'main' };
  const attempt = await createWorktree(home, project, 'N-1', 1);
  const repo = home.repoDir(project), folder = join(w.home, 'worktrees', 'N');
  const bisect = join(folder, 'vibmngr-bisect-aB3xY9');
  const leftovers = [join(folder, `read-${randomUUID()}`), join(folder, `batch-${randomUUID()}`), bisect, join(folder, '.settings-N-1-a1-x')];
  for (const dir of [leftovers[0], leftovers[1], join(bisect, 'tree')]) sh(repo, 'worktree', 'add', '-q', '--detach', dir, w.remote.seed);
  mkdirSync(join(leftovers[3], 'closed'), { recursive: true });
  writeFileSync(join(leftovers[3], 'closed', 'file'), 'x');
  chmodSync(join(leftovers[3], 'closed'), 0o500);
  writeFileSync(join(folder, '.settings-file'), '{}');
  const outside = tempDir('vibmngr-outside-'); t.after(async () => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'mine.txt'), 'mine\n');
  const links = [join(folder, `read-${randomUUID()}`), join(folder, '.link')];
  for (const link of links) symlinkSync(outside, link);
  const unknown = ['notes', 'read-me', 'vibmngr-bisect-toolong1'].map((name) => join(folder, name));
  for (const dir of unknown) mkdirSync(dir);

  await w.started();
  for (const path of [...leftovers, join(folder, '.settings-file')]) assert.equal(existsSync(path), false, path);
  for (const link of links) assert.throws(() => lstatSync(link), { code: 'ENOENT' });
  const listed = sh(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree '));
  assert.equal(listed.length, 2, listed.join('\n')); // the clone itself and the attempt
  assert.ok(listed[1].endsWith('/N-1-a1'));
  for (const path of [join(attempt.dir, 'README.md'), join(outside, 'mine.txt'), ...unknown]) assert.equal(existsSync(path), true, path);
  assert.deepEqual(w.said, []);
});

test('a leftover that cannot be removed does not stop the runner from claiming', { skip: process.getuid?.() === 0 && 'root can remove anything' }, async (t) => {
  const w = await world(t);
  const folder = join(w.home, 'worktrees', 'N');
  const stays = join(folder, `read-${randomUUID()}`), goes = join(w.home, 'worktrees', 'P', `read-${randomUUID()}`);
  for (const dir of [stays, goes]) mkdirSync(dir, { recursive: true });
  chmodSync(folder, 0o500);
  try {
    await w.started();
    assert.equal(existsSync(stays), true);
    assert.equal(existsSync(goes), false);
    assert.equal(w.said.length, 1, w.said.join('\n'));
    assert.match(w.said[0], /removing leftovers in .*read-/);
  } finally { chmodSync(folder, 0o700); }
});
