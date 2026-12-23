// What a runner that was killed leaves outside and inside its own folder: the private folders of its runs in the system's
// temporary folder, and the locked record of a checkout that was only half made. The server is real (over HTTP).
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createJoinCode } from '../server/engine/machines.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';
import { one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

/** A world as in runner-tidy.test.ts, with the system's temporary folder set to one of the test's own. */
async function world(t: TestContext, adapter: ProviderAdapter = fakeAdapter) {
  const before = process.env.TMPDIR;
  const temp = realpathSync(tempDir('vibmngr-temp-'));
  process.env.TMPDIR = temp;
  t.after(() => {
    if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before;
    rmSync(temp, { recursive: true, force: true });
  });
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const calls: string[] = [];
  const net: typeof fetch = async (input, init) => { calls.push(new URL(String(input)).pathname.replace('/api/runner/', '')); return fetch(input, init); };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: adapter.kind, name: 'Test laptop', pollMs: 20, fetch: net,
    adapters: registryOf([adapter]), sandbox: { available: () => false, allowUnsandboxed: true },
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
  /** Starts the loop and waits for its first claim: the tidying of the start is over by then. */
  const started = async () => {
    runner.begin();
    const end = Date.now() + 10_000;
    while (!calls.includes('claim')) { assert.ok(Date.now() < end, 'timed out waiting for the first claim'); await new Promise((r) => setTimeout(r, 5)); }
  };
  /** How this runner's folders in the temporary folder begin. */
  const own = `vibmngr-run-${createHash('sha256').update(home).digest('hex').slice(0, 12)}-`;
  return { s, runner, home, temp, own, remote, machineId, said, calls, started };
}

const runFolders = (temp: string) => readdirSync(temp).filter((name) => name.startsWith('vibmngr-run-'));

for (const throws of [false, true]) {
  test(`a run has one private folder, named for this runner, and it is gone after ${throws ? 'an adapter that throws' : 'the run'}`, async (t) => {
    const seen: { folders: string[]; real: boolean }[] = [];
    const watching: ProviderAdapter = {
      ...fakeAdapter,
      run: async (run) => {
        const folders = runFolders(process.env.TMPDIR!);
        seen.push({ folders, real: folders.every((name) => lstatSync(join(process.env.TMPDIR!, name)).isDirectory()) });
        if (throws) throw new Error('the adapter broke');
        return fakeAdapter.run(run);
      },
    };
    const w = await world(t, watching);
    seedProject(w.s.db, w.machineId, { repoUrl: w.remote.remote });
    await w.started();
    const end = Date.now() + 20_000;
    while (!w.calls.some((call) => /^jobs\/[^/]+\/finish$/.test(call))) {
      assert.ok(Date.now() < end, `timed out waiting for a finished job: ${w.calls.join(' ')}`);
      await new Promise((r) => setTimeout(r, 5));
    }
    await w.runner.stop();
    assert.ok(seen.length > 0, 'the adapter ran');
    for (const { folders, real } of seen) {
      assert.equal(folders.length, 1, folders.join(' '));
      assert.ok(folders[0].startsWith(w.own), folders[0]);
      assert.equal(real, true);
    }
    assert.deepEqual(runFolders(w.temp), []);
  });
}

test('at the start the folders of killed runs go, and what is not one of them stays', async (t) => {
  const w = await world(t);
  const left = join(w.temp, `${w.own}aB3xY9`);
  mkdirSync(join(left, 'closed'), { recursive: true });
  writeFileSync(join(left, 'claude.json'), '{}');
  writeFileSync(join(left, 'closed', 'file'), 'x');
  chmodSync(join(left, 'closed'), 0o500);
  const other = join(w.temp, 'vibmngr-run-000000000000-aB3xY9'), old = join(w.temp, 'vibmngr-run-aB3xY9');
  for (const dir of [other, old]) { mkdirSync(dir); writeFileSync(join(dir, 'claude.json'), '{}'); }
  const file = join(w.temp, `${w.own}file00`);
  writeFileSync(file, 'x');
  const outside = tempDir('vibmngr-outside-');
  writeFileSync(join(outside, 'mine.txt'), 'mine\n');
  const link = join(w.temp, `${w.own}link00`);
  symlinkSync(outside, link);

  await w.started();
  assert.equal(existsSync(left), false);
  for (const path of [join(other, 'claude.json'), join(old, 'claude.json'), file, join(outside, 'mine.txt')]) assert.equal(existsSync(path), true, path);
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.deepEqual(w.said, []);
});

test('a run folder that cannot be removed is said once and does not stop the runner from claiming', { skip: process.getuid?.() === 0 && 'root can remove anything' }, async (t) => {
  const w = await world(t);
  const left = join(w.temp, `${w.own}aB3xY9`);
  mkdirSync(left);
  chmodSync(w.temp, 0o500);
  try {
    await w.started();
    assert.equal(existsSync(left), true);
    assert.equal(w.said.length, 1, w.said.join('\n'));
    assert.match(w.said[0], /removing old run folders: .*vibmngr-run-/);
  } finally { chmodSync(w.temp, 0o700); }
});

/** A runner's folder with a clone of a fresh remote, without a server. */
function machine(t: TestContext) {
  const remote = makeRemote();
  const root = tempDir('vibmngr-runner-home-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  return { remote, home, project, repo: home.repoDir(project), create: () => createWorktree(home, project, 'N-1', 1) };
}

/** Leaves the record as a runner killed during `git worktree add` does: locked, with git's own text for that time. */
const cutOff = (repo: string, dir: string, reason = 'initializing') => sh(repo, 'worktree', 'lock', '--reason', reason, dir);

for (const folder of ['gone', 'half made'] as const) {
  test(`a record left locked with its folder ${folder} does not stop the attempt from being made again`, async (t) => {
    const w = machine(t);
    const first = await w.create();
    cutOff(w.repo, first.dir);
    if (folder === 'gone') rmSync(first.dir, { recursive: true, force: true });
    else rmSync(join(first.dir, 'README.md'));
    // What stood in the way: git keeps a locked record through a prune, and with it the branch.
    sh(w.repo, 'worktree', 'prune');
    assert.throws(() => sh(w.repo, 'branch', '-D', first.branch));

    const again = await w.create();
    assert.equal(again.dir, first.dir);
    assert.equal(readFileSync(join(again.dir, 'README.md'), 'utf8'), '# Project\n');
    assert.doesNotMatch(sh(w.repo, 'worktree', 'list', '--porcelain'), /^locked/m);
  });
}

test('after a start the half-made record of a gone folder is forgotten; other locks and other folders stay', async (t) => {
  const w = await world(t);
  const home = new RunnerHome(w.home);
  const project = { id: 'p1', key: 'N', repo_url: w.remote.remote, main_branch: 'main' };
  const attempt = (n: number) => createWorktree(home, project, 'N-1', n);
  const [gone, otherText, there] = [await attempt(1), await attempt(2), await attempt(3)];
  const repo = home.repoDir(project);
  const read = join(w.home, 'worktrees', 'N', `read-${randomUUID()}`);
  const outside = join(realpathSync(tempDir('vibmngr-outside-')), 'elsewhere');
  for (const dir of [read, outside]) sh(repo, 'worktree', 'add', '-q', '--detach', dir, w.remote.seed);
  for (const dir of [gone.dir, there.dir, read, outside]) cutOff(repo, dir);
  cutOff(repo, otherText.dir, 'on a drive that is not plugged in');
  for (const dir of [gone.dir, otherText.dir, outside]) rmSync(dir, { recursive: true, force: true });

  await w.started();
  const listed = sh(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).map((l) => basename(l));
  assert.deepEqual(listed.slice(1).sort(), ['N-1-a2', 'N-1-a3', 'elsewhere']);
  assert.equal(existsSync(join(there.dir, 'README.md')), true);
  assert.equal(existsSync(read), false);
  assert.deepEqual(w.said, []);
});

test("git writes the lock of a checkout it is making in English, whatever the machine's language", async (t) => {
  const w = machine(t);
  pushCommit(w.remote.remote, { '.gitattributes': 'README.md filter=look\n' }, 'Filter');
  await w.create();
  // The filter runs while `worktree add` writes the files, and copies the lock that is there at that moment.
  const seen = join(w.home.root, 'seen');
  sh(w.repo, 'config', 'filter.look.smudge', `cp '${w.repo}'/.git/worktrees/*/locked '${seen}'; cat`);
  const before = { LANG: process.env.LANG, LANGUAGE: process.env.LANGUAGE, LC_ALL: process.env.LC_ALL };
  t.after(() => { for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  Object.assign(process.env, { LANG: 'en_US.utf8', LANGUAGE: 'de', LC_ALL: 'en_US.utf8' });
  await w.create();
  assert.equal(readFileSync(seen, 'utf8').trim(), 'initializing');
});
