// Putting the kept work of the last attempt into the new files can be cut off (the runner is killed while git writes) or
// fail part way (a read-only folder, a full disk). Neither may lose work, pass half of it off as all of it, or start the
// engineer on mixed files. Real git and the real build job, with no server; only what the engineer does is written by the
// test. A runner that is killed is a child process of the test that a git filter, or the engineer, kills.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { RoleResult, RoleRun } from '../runner/adapters/types.ts';
import { RunnerHome, createWorktree, discardAttempt, resumeWork } from '../runner/git.ts';
import { runBuild } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import type { BuildPayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';

const put = (dir: string, path: string, text: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
const read = (dir: string, path: string) => (existsSync(join(dir, path)) ? readFileSync(join(dir, path), 'utf8') : null);

/** The files of the main line. git writes the files of a tree in the order of their names. */
const MAIN = { '.gitignore': 'ignored.log\n', 'a-changed.txt': 'main\n', 'm-middle.txt': 'main\n', 'old.txt': 'old\n', 'zz/locked.txt': 'main\n' };
/** What the cut-off attempt left of them: null is a file it deleted. */
const KEPT: Record<string, string | null> = {
  'a-changed.txt': 'kept\n', 'b-new.txt': 'kept, new\n', 'committed.txt': 'kept, committed\n', 'm-middle.txt': 'kept\n',
  'old.txt': null, 'sub/new.txt': 'kept, new in a new folder\n', 'z-late.txt': 'kept, new and written late\n', 'zz/locked.txt': 'kept\n',
};
const NAMES = [...new Set([...Object.keys(MAIN), ...Object.keys(KEPT)])].sort();

const contents = (dir: string) => Object.fromEntries(NAMES.map((path) => [path, read(dir, path)]));
const AS_MAIN = Object.fromEntries(NAMES.map((path) => [path, (MAIN as Record<string, string>)[path] ?? null]));
const AS_KEPT = Object.fromEntries(NAMES.map((path) => [path, path in KEPT ? KEPT[path] : (MAIN as Record<string, string>)[path]]));

/** What attempt 1 does before it is cut off. */
function halfDone(dir: string) {
  put(dir, 'committed.txt', KEPT['committed.txt']!);
  sh(dir, 'add', 'committed.txt'); sh(dir, 'commit', '-q', '-m', 'First part');
  for (const [path, text] of Object.entries(KEPT)) {
    if (text === null) rmSync(join(dir, path)); else put(dir, path, text);
  }
}

function world(t: { after(fn: () => unknown): void }) {
  const remote = makeRemote();
  pushCommit(remote.remote, MAIN, 'Files to work on');
  const root = tempDir('vibmngr-cut-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const home = new RunnerHome(join(root, 'home'));
  const project = { id: 'p1', key: 'N', name: 'N', repo_url: remote.remote, main_branch: 'main' };
  const repo = home.repoDir(project);
  const logs: string[] = [];
  const env = (run: (r: RoleRun) => void | 'limit'): JobEnv => ({
    home,
    adapters: registryOf([{
      ...fakeAdapter,
      async run(r: RoleRun): Promise<RoleResult> {
        const base = { text: '', usage: { tokensIn: 1, tokensOut: 1, costEstimated: false }, limitsSeen: [], durationMs: 1 };
        return run(r) === 'limit' ? { ...base, state: 'limit', limit: { window: 'five_hour', tech: 'test limit' } } : { ...base, state: 'error' };
      },
    }]),
    defaultAdapter: 'fake', secrets: {}, emit: () => {}, log: (text) => { logs.push(text); }, signal: new AbortController().signal, now: Date.now,
    sandbox: { available: () => false, allowUnsandboxed: true },
  });
  const payload = (n: number, resume: boolean): BuildPayload => ({
    kind: 'build', project, attempt: { id: `a${n}`, n, branch: `loop/N-1-a${n}` }, task: { id: 'N-1', title: 'A task', body: 'Do it.', hint: null, files: [], checks: [], allow_test_edits: false },
    role: { provider_kind: 'fake', model: null, tier: 'standard', effort: 'medium' }, last_failure: null, max_seconds: 30, max_usd: null, ...(resume ? { resume: true as const } : {}),
  });
  return {
    root, home, project, repo, logs, env, payload,
    mark: (n: number) => join(home.root, 'building', 'N', `N-1-a${n}`),
    dir: (n: number) => home.worktreeDir(project, 'N-1', n),
    /** Attempt 1, cut off by a usage limit: its work is kept. */
    async cutOff(work: (dir: string) => void = halfDone) {
      assert.equal((await runBuild(env((r) => { work(r.cwd); return 'limit'; }), payload(1, false))).outcome, 'limit');
      assert.equal(sh(repo, 'for-each-ref', '--format=x', 'refs/attempts/N-1/'), 'x', 'the work is kept');
    },
    /** Has git run `script` as the smudge filter of `paths` in the clone. The script gets the file on its input. */
    filter(paths: string, script: string, required = false) {
      const file = join(root, 'filter.sh');
      writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      appendFileSync(join(repo, '.git', 'info', 'attributes'), `${paths} filter=cut\n`);
      sh(repo, 'config', 'filter.cut.smudge', `'${file}' %f`);
      sh(repo, 'config', 'filter.cut.clean', 'cat');
      if (required) sh(repo, 'config', 'filter.cut.required', 'true');
    },
  };
}
type World = ReturnType<typeof world>;

/** Runs a build in a process of its own, which `engineer` (code) or a git filter may kill. Returns the signal that ended it. */
function runInChild(w: World, p: BuildPayload, engineer: string): Promise<string | null> {
  const here = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const code = `
    import { writeFileSync } from 'node:fs';
    import { registryOf } from ${here('../runner/adapters/index.ts')};
    import { fakeAdapter } from ${here('../runner/adapters/fake.ts')};
    import { RunnerHome } from ${here('../runner/git.ts')};
    import { runBuild } from ${here('../runner/jobs.ts')};
    process.env.KILL_PID = String(process.pid);
    const adapter = { ...fakeAdapter, async run(r) { ${engineer} } };
    await runBuild({
      home: new RunnerHome(${JSON.stringify(w.home.root)}), adapters: registryOf([adapter]), defaultAdapter: 'fake', secrets: {},
      emit: () => {}, log: () => {}, signal: new AbortController().signal, now: Date.now,
      sandbox: { available: () => false, allowUnsandboxed: true },
    }, ${JSON.stringify(p)});
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'ignore', 'inherit'] });
  return new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', (_, signal) => resolve(signal)); });
}

test('a runner that is killed while git writes the kept work loses none of it: the next attempt has it all', async (t) => {
  const w = world(t);
  await w.cutOff();
  // Kills the runner and then git with this filter (git has a process group of its own). Only in the child: KILL_PID.
  const fired = join(w.root, 'fired');
  w.filter('m-middle.txt', `in=$(cat)\nif [ "$in" = kept ] && [ -n "$KILL_PID" ]; then : > '${fired}'; kill -9 "$KILL_PID"; kill -9 0; fi\nprintf '%s\\n' "$in"`);

  assert.equal(await runInChild(w, w.payload(2, true), 'throw new Error("the engineer must not start");'), 'SIGKILL');
  assert.ok(existsSync(fired), 'the runner was killed by the write');
  assert.equal(read(w.dir(2), 'a-changed.txt'), 'kept\n', 'some files were written');
  assert.equal(read(w.dir(2), 'z-late.txt'), null, 'and others were not');
  assert.equal(existsSync(w.mark(2)), false, 'half of the work is not marked as the work of this attempt');

  // The next runner clears the attempt away.
  assert.equal(await discardAttempt(w.home, w.project, 'N-1', 2, Date.now(), (text) => w.logs.push(text)), null, 'nothing half written is kept');
  assert.equal(existsSync(w.dir(2)), false);

  let seen: Record<string, string | null> = {}, status = '', head = '';
  await runBuild(w.env((r) => { seen = contents(r.cwd); status = sh(r.cwd, 'status', '--porcelain', '-uall'); head = sh(r.cwd, 'rev-parse', 'HEAD'); }), w.payload(3, true));
  assert.deepEqual(seen, AS_KEPT);
  assert.equal(head, sh(w.repo, 'rev-parse', 'refs/remotes/origin/main'), 'on the main line');
  assert.deepEqual(status.split('\n').map((line) => line.slice(3)).sort(), Object.keys(KEPT).sort(), 'and not committed');
});

for (const resume of [true, false]) {
  test(`the build mark is set when the engineer starts and not before, ${resume ? 'going on from kept work' : 'starting clean'}`, async (t) => {
    const w = world(t);
    await w.cutOff();
    const seen = join(w.root, 'mark-while-writing');
    w.filter('m-middle.txt', `in=$(cat)\nif [ "$in" = kept ]; then if [ -e '${w.mark(2)}' ]; then echo there; else echo not-there; fi >> '${seen}'; fi\nprintf '%s\\n' "$in"`);
    let atStart: boolean | undefined;
    await runBuild(w.env(() => { atStart = existsSync(w.mark(2)); }), w.payload(2, resume));
    assert.equal(atStart, true);
    assert.equal(existsSync(seen) ? readFileSync(seen, 'utf8') : '', resume ? 'not-there\n' : '');
  });
}

test('when writing the kept work fails part way, every file is as on the main line again', { skip: process.getuid?.() === 0 && 'root can write into a read-only folder' }, async (t) => {
  const w = world(t);
  await w.cutOff();
  const written = join(w.root, 'written');
  w.filter('*.txt', `echo "$1" >> '${written}'\ncat`);
  const { dir } = await createWorktree(w.home, w.project, 'N-1', 2);
  put(dir, 'ignored.log', 'installed\n');
  rmSync(written);
  chmodSync(join(dir, 'zz'), 0o500);
  t.after(() => { if (existsSync(join(dir, 'zz'))) chmodSync(join(dir, 'zz'), 0o700); });

  assert.equal(await resumeWork(w.home, w.project, 'N-1', 2, Date.now(), (text) => w.logs.push(text)), false);
  assert.match(readFileSync(written, 'utf8'), /^z-late\.txt$/m, 'other files were written before it failed');
  assert.equal(sh(dir, 'status', '--porcelain', '-uall'), '');
  assert.deepEqual(contents(dir), AS_MAIN);
  assert.equal(existsSync(join(dir, 'sub')), false, 'a folder made for a new file is gone too');
  assert.equal(read(dir, 'ignored.log'), 'installed\n');
  assert.match(w.logs.join(''), /could not be written into the files \(.*\), so this attempt starts clean/s);
});

test('putting the files back leaves an ignored file that stood where a kept one was to be written', { skip: process.getuid?.() === 0 && 'root can write into a read-only folder' }, async (t) => {
  const w = world(t);
  await w.cutOff((dir) => { put(dir, 'zz/ignored.log', 'committed against .gitignore\n'); sh(dir, 'add', '-f', 'zz/ignored.log'); sh(dir, 'commit', '-q', '-m', 'Log'); });
  const { dir } = await createWorktree(w.home, w.project, 'N-1', 2);
  put(dir, 'zz/ignored.log', 'installed\n');
  chmodSync(join(dir, 'zz'), 0o500);
  t.after(() => { if (existsSync(join(dir, 'zz'))) chmodSync(join(dir, 'zz'), 0o700); });
  assert.equal(await resumeWork(w.home, w.project, 'N-1', 2, Date.now(), (text) => w.logs.push(text)), false);
  assert.equal(read(dir, 'zz/ignored.log'), 'installed\n');
  assert.equal(sh(dir, 'status', '--porcelain', '-uall'), '');
});

test('putting the files back removes a new file that the main line would ignore', { skip: process.getuid?.() === 0 && 'root can write into a read-only folder' }, async (t) => {
  const w = world(t);
  await w.cutOff((dir) => { put(dir, '.gitignore', ''); put(dir, 'ignored.log', 'kept\n'); put(dir, 'zz/locked.txt', 'kept\n'); });
  const { dir } = await createWorktree(w.home, w.project, 'N-1', 2);
  chmodSync(join(dir, 'zz'), 0o500);
  t.after(() => { if (existsSync(join(dir, 'zz'))) chmodSync(join(dir, 'zz'), 0o700); });
  assert.equal(await resumeWork(w.home, w.project, 'N-1', 2, Date.now(), (text) => w.logs.push(text)), false);
  assert.equal(read(dir, 'ignored.log'), null);
  assert.deepEqual(contents(dir), AS_MAIN);
});

test('when the files cannot be put back either, the build fails on the computer and the engineer never starts', async (t) => {
  const w = world(t);
  await w.cutOff();
  // Fails from the first kept file on, so neither the write nor the way back gets through.
  const broken = join(w.root, 'broken');
  w.filter('m-middle.txt', `in=$(cat)\nif [ "$in" = kept ]; then : > '${broken}'; fi\nif [ -e '${broken}' ]; then exit 1; fi\nprintf '%s\\n' "$in"`, true);
  let started = false;
  // A job that throws is reported by the runner as failed on this computer, which the server does not count as a try.
  await assert.rejects(runBuild(w.env(() => { started = true; }), w.payload(2, true)), /could not be written into the files.*could not be put back/s);
  assert.equal(started, false);
  assert.equal(existsSync(w.mark(2)), false);
  assert.equal(existsSync(w.dir(2)), false, 'the mixed files are cleared away');
  assert.equal(sh(w.repo, 'for-each-ref', '--format=x', 'refs/attempts/N-1/'), 'x', 'and are not kept as work');
});

test('a runner that is killed while the engineer works still has its uncommitted work kept', async (t) => {
  const w = world(t);
  const work = `writeFileSync(r.cwd + '/a-changed.txt', 'not committed\\n'); writeFileSync(r.cwd + '/b-new.txt', 'new\\n'); process.kill(process.pid, 'SIGKILL'); await new Promise(() => {});`;
  assert.equal(await runInChild(w, w.payload(1, false), work), 'SIGKILL');
  const ref = await discardAttempt(w.home, w.project, 'N-1', 1, Date.now(), (text) => w.logs.push(text));
  assert.ok(ref, 'the work is kept');
  assert.equal(sh(w.repo, 'show', `${ref}:a-changed.txt`), 'not committed');
  assert.equal(sh(w.repo, 'show', `${ref}:b-new.txt`), 'new');
});
