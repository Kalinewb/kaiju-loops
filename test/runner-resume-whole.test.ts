// The kept work of the last attempt goes into the next one whole: a file it deleted is gone, an installed file it would
// have written over is there again when the write fails, and a git lock left in the clone does not stop the build. Real git
// and the real build job, with no server; only what the engineer does is written by the test. The installed files and the
// read-only folders are made by the project's install command, which runs before the kept work is written.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { RoleResult, RoleRun } from '../runner/adapters/types.ts';
import { RunnerHome } from '../runner/git.ts';
import { runBuild } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import type { BuildPayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';

const ROOT = process.getuid?.() === 0 && 'root can write into a read-only folder';

const put = (dir: string, path: string, text: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
const read = (dir: string, path: string) => (existsSync(join(dir, path)) ? readFileSync(join(dir, path), 'utf8') : null);
const mode = (path: string) => lstatSync(path).mode & 0o7777;
/** What a commit of everything in the worktree would hold, by name. */
const wouldCommit = (dir: string) => { sh(dir, 'add', '-A'); return sh(dir, 'ls-files').split('\n'); };
const status = (dir: string) => sh(dir, 'status', '--porcelain', '-uall');
/** The paths that differ from the main line, staged or not. */
const changed = (dir: string) => sh(dir, 'diff', '--name-only', '--no-renames', 'HEAD').split('\n').filter(Boolean).sort();

/** The files of the main line. git writes the files of a tree in the order of their names. */
const MAIN = { '.gitignore': 'ignored*\n/ext\n', 'a-changed.txt': 'main\n', 'd/x.txt': 'main\n', 'zz/locked.txt': 'main\n', 'zz/stays.txt': 'main\n' };

function world(t: { after(fn: () => unknown): void }) {
  const remote = makeRemote();
  pushCommit(remote.remote, MAIN, 'Files to work on');
  const root = tempDir('vibmngr-whole-');
  const home = new RunnerHome(join(root, 'home'));
  const project = { id: 'p1', key: 'N', name: 'N', repo_url: remote.remote, main_branch: 'main' };
  const repo = home.repoDir(project);
  const worktrees = join(home.root, 'worktrees', 'N');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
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
  const payload = (n: number, resume: boolean, install?: string): BuildPayload => ({
    kind: 'build', project, attempt: { id: `a${n}`, n, branch: `loop/N-1-a${n}` }, task: { id: 'N-1', title: 'A task', body: 'Do it.', hint: null, files: [], checks: [], allow_test_edits: false },
    role: { provider_kind: 'fake', model: null, tier: 'standard', effort: 'medium' }, last_failure: null, max_seconds: 30, max_usd: null,
    ...(resume ? { resume: true as const } : {}), ...(install ? { install: { cmd: install, timeout_s: 30 } } : {}),
  });
  const w = {
    root, home, project, repo, logs, env, payload, remote: remote.remote,
    lines: (text: RegExp) => logs.join('').split('\n').filter((line) => text.test(line)),
    /** What lies beside the attempts' worktrees, where copies of installed files are kept while the kept work is written. */
    beside: () => readdirSync(worktrees),
    /** Attempt 1, cut off by a usage limit: its work is kept. */
    async cutOff(work: (dir: string) => void) {
      assert.equal((await runBuild(env((r) => { work(r.cwd); return 'limit'; }), payload(1, false))).outcome, 'limit');
      assert.equal(sh(repo, 'for-each-ref', '--format=x', 'refs/attempts/N-1/'), 'x', 'the work is kept');
    },
    /** Attempt `n`, which is to go on. Returns what `look` saw in its worktree when the engineer started. */
    async goOn<T>(n: number, look: (dir: string) => T, install?: string): Promise<T> {
      let seen: { value: T } | undefined, broke: unknown;
      // An assertion that fails inside the run would only end it as an error, so it is thrown again out here.
      await runBuild(env((r) => { try { seen = { value: look(r.cwd) }; } catch (e) { broke = e; } }), payload(n, true, install));
      if (broke) throw broke;
      assert.ok(seen, 'the engineer started');
      return seen.value;
    },
    /** Has git write the name of every file it puts into a worktree of this clone to the returned file. */
    noteWrites() {
      const written = join(root, 'written'), script = join(root, 'filter.sh');
      writeFileSync(script, `#!/bin/sh\necho "$1" >> '${written}'\ncat\n`, { mode: 0o755 });
      appendFileSync(join(repo, '.git', 'info', 'attributes'), '* filter=note\n');
      sh(repo, 'config', 'filter.note.smudge', `'${script}' %f`);
      sh(repo, 'config', 'filter.note.clean', 'cat');
      writeFileSync(written, '');
      return () => readFileSync(written, 'utf8').split('\n');
    },
  };
  return w;
}

test('kept work whose only change is a deletion in a read-only folder: the file is gone and stays out of the next commit', { skip: ROOT }, async (t) => {
  const w = world(t);
  await w.cutOff((dir) => { rmSync(join(dir, 'zz/locked.txt')); });
  const seen = await w.goOn(2, (dir) => ({ file: read(dir, 'zz/locked.txt'), other: read(dir, 'zz/stays.txt'), changed: changed(dir), commit: wouldCommit(dir) }), 'chmod 500 zz');
  assert.equal(seen.file, null);
  assert.equal(seen.other, 'main\n');
  assert.deepEqual(seen.changed, ['zz/locked.txt']);
  assert.ok(!seen.commit.includes('zz/locked.txt'), seen.commit.join(' '));
  assert.equal(w.lines(/going on from the unfinished work/).length, 1);
});

for (const ignored of [false, true]) {
  test(`a deletion in a read-only folder beside other changes${ignored ? ', of a file the kept work also ignores' : ''}: all of it is there`, { skip: ROOT }, async (t) => {
    const w = world(t);
    await w.cutOff((dir) => {
      rmSync(join(dir, 'zz/locked.txt'));
      rmSync(join(dir, 'd/x.txt'));
      put(dir, 'a-changed.txt', 'kept\n');
      put(dir, 'sub/new.txt', 'kept, new\n');
      if (ignored) put(dir, '.gitignore', `${MAIN['.gitignore']}locked.txt\n`);
    });
    const seen = await w.goOn(2, (dir) => ({
      files: ['a-changed.txt', 'd/x.txt', 'sub/new.txt', 'zz/locked.txt', 'zz/stays.txt'].map((path) => read(dir, path)), commit: wouldCommit(dir),
    }), 'chmod 500 zz');
    assert.deepEqual(seen.files, ['kept\n', null, 'kept, new\n', null, 'main\n']);
    assert.ok(!seen.commit.includes('zz/locked.txt') && !seen.commit.includes('d/x.txt'), seen.commit.join(' '));
  });
}

test('kept work that replaced a folder by a link out of the worktree: nothing outside is removed', { skip: ROOT }, async (t) => {
  const w = world(t);
  const outside = join(w.root, 'outside');
  put(outside, 'x.txt', 'outside\n');
  // The second deletion is one git cannot do, so the files the kept work deletes are gone through.
  await w.cutOff((dir) => { rmSync(join(dir, 'd'), { recursive: true }); symlinkSync(outside, join(dir, 'd')); rmSync(join(dir, 'zz/locked.txt')); });
  const seen = await w.goOn(2, (dir) => ({ link: readlinkSync(join(dir, 'd')), locked: read(dir, 'zz/locked.txt'), outside: read(outside, 'x.txt') }), 'chmod 500 zz');
  assert.deepEqual(seen, { link: outside, locked: null, outside: 'outside\n' });
});

test('installed files that the kept work writes over are back, with their rights, when a later file fails', { skip: ROOT }, async (t) => {
  const w = world(t);
  const outside = join(w.root, 'outside');
  put(outside, 'inner.txt', 'outside\n');
  await w.cutOff((dir) => {
    put(dir, 'ignored.log', 'kept\n');
    put(dir, 'ignored-link', 'kept\n');
    // A file, and a link, stand where the kept work needs a folder.
    put(dir, 'ignored-file/inner.txt', 'kept\n');
    put(dir, 'ext/inner.txt', 'kept\n');
    sh(dir, 'add', '-f', 'ignored.log', 'ignored-link', 'ignored-file/inner.txt', 'ext/inner.txt'); sh(dir, 'commit', '-q', '-m', 'Against .gitignore');
    put(dir, 'zz/locked.txt', 'kept\n');
  });
  const written = w.noteWrites();
  const install = `printf 'installed\\n' > ignored.log && chmod 750 ignored.log && ln -s d/x.txt ignored-link && printf 'installed\\n' > ignored-file && ln -s '${outside}' ext && chmod 500 zz`;
  const seen = await w.goOn(2, (dir) => ({
    log: read(dir, 'ignored.log'), mode: mode(join(dir, 'ignored.log')), link: readlinkSync(join(dir, 'ignored-link')), linked: read(dir, 'd/x.txt'),
    file: read(dir, 'ignored-file'), ext: readlinkSync(join(dir, 'ext')), outside: read(outside, 'inner.txt'), status: status(dir), beside: w.beside(),
  }), install);
  assert.ok(written().includes('ignored.log'), 'the installed file was written over before the write failed');
  assert.deepEqual(seen, {
    log: 'installed\n', mode: 0o750, link: 'd/x.txt', linked: 'main\n', file: 'installed\n', ext: outside, outside: 'outside\n', status: '', beside: ['N-1-a2'],
  });
  assert.equal(w.lines(/could not be written into the files .*, so this attempt starts clean/).length, 1);
});

test('when the write works, the kept version stands where the installed file was and no copy is left', async (t) => {
  const w = world(t);
  await w.cutOff((dir) => { put(dir, 'ignored.log', 'kept\n'); sh(dir, 'add', '-f', 'ignored.log'); sh(dir, 'commit', '-q', '-m', 'Against .gitignore'); });
  const seen = await w.goOn(2, (dir) => ({ log: read(dir, 'ignored.log'), beside: w.beside() }), "printf 'installed\\n' > ignored.log");
  assert.deepEqual(seen, { log: 'kept\n', beside: ['N-1-a2'] });
});

test('when an installed file cannot be copied, nothing is written and the attempt starts clean', { skip: ROOT }, async (t) => {
  const w = world(t);
  await w.cutOff((dir) => {
    put(dir, 'a-changed.txt', 'kept\n');
    put(dir, 'ignored.log', 'kept\n'); sh(dir, 'add', '-f', 'ignored.log'); sh(dir, 'commit', '-q', '-m', 'Against .gitignore');
  });
  const seen = await w.goOn(2, (dir) => ({ changed: read(dir, 'a-changed.txt'), mode: mode(join(dir, 'ignored.log')), beside: w.beside() }),
    "printf 'installed\\n' > ignored.log && chmod 000 ignored.log");
  assert.deepEqual(seen, { changed: 'main\n', mode: 0, beside: ['N-1-a2'] });
  assert.equal(w.lines(/could not be copied .*, so this attempt starts clean/).length, 1);
});

/** Attempt 1's work, then attempt 2 with a lock in the clone that a killed git left. `engineer` runs as attempt 2. */
async function lockedClone(w: ReturnType<typeof world>, engineer: (dir: string) => void | 'limit') {
  await w.cutOff((dir) => { put(dir, 'a-changed.txt', 'kept\n'); put(dir, 'sub/new.txt', 'kept, new\n'); rmSync(join(dir, 'd/x.txt')); });
  const lock = join(w.repo, '.git', 'packed-refs.lock');
  writeFileSync(lock, '');
  let seen: unknown;
  await runBuild(w.env((r) => {
    seen = { files: ['a-changed.txt', 'sub/new.txt', 'd/x.txt'].map((path) => read(r.cwd, path)), lock: existsSync(lock) };
    // Taken away here, so that the end of the attempt is not what is judged.
    rmSync(lock);
    return engineer(r.cwd);
  }), w.payload(2, true));
  assert.deepEqual(seen, { files: ['kept\n', 'kept, new\n', null], lock: true }, 'all of the kept work, and the lock was not touched');
  assert.equal(w.lines(/name of the unfinished work/).length, 1);
}

test('a lock in the clone that stops the removal of a name does not stop the build', async (t) => {
  await lockedClone(world(t), () => {});
});

for (const moved of [false, true]) {
  test(`after such a lock, work that the engineer put back does not come back${moved ? ', also when the main line moved on' : ''}`, async (t) => {
    const w = world(t);
    await lockedClone(w, (dir) => {
      sh(dir, 'reset', '-q', '--hard', 'HEAD'); sh(dir, 'clean', '-qfd');
      // As when another task's job fetched the main line while this engineer worked.
      if (moved) { pushCommit(w.remote, { 'other.txt': 'other\n' }, 'Another change'); sh(w.repo, 'fetch', '-q', 'origin'); }
      return 'limit';
    });
    const seen = await w.goOn(3, (dir) => ({ files: ['a-changed.txt', 'sub/new.txt', 'd/x.txt'].map((path) => read(dir, path)), status: status(dir) }));
    assert.deepEqual(seen, { files: ['main\n', null, 'main\n'], status: '' });
  });
}
