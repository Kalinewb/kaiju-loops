// A merge notes each commit in the clone before it pushes it. A job that starts the merge again, after the runner was
// lost, then knows its own commit, also where comparing changes would miss it.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { RunnerHome, createWorktree, discardAttempt } from '../runner/git.ts';
import { mergeAttempt } from '../runner/merge.ts';
import type { MergePayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';

const TAKEN_OUT = 'This change was already on main and has been taken back out since, so it was not merged.';
const lines = (...changed: string[]) => ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((l) => (changed.includes(l) ? l.toUpperCase() : l)).join('\n') + '\n';

/** An attempt that changes a file that is on the main line: by default its line "d". */
async function attempted(t: TestContext, before = lines(), after = lines('d')) {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const home = new RunnerHome(root);
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  pushCommit(remote.remote, { 'list.txt': before }, 'a list');
  const project = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  const wt = await createWorktree(home, project, 'N-1', 1);
  writeFileSync(join(wt.dir, 'list.txt'), after);
  sh(wt.dir, 'commit', '-q', '-am', 'the change');
  const head = sh(wt.dir, 'rev-parse', 'HEAD');
  const repo = home.repoDir(project);
  const payload: MergePayload = {
    kind: 'merge', head_sha: head, project_stage: 'development',
    project: { ...project, name: 'Notch' },
    task: { id: 'N-1', title: 't', body: '', hint: null, checks: [], files: [], allow_test_edits: false }, attempt: { id: 'a', n: 1, branch: wt.branch },
  };
  const logged: string[] = [];
  const merge = () => mergeAttempt(home, payload, (line) => { logged.push(line); });
  /** Every note of a commit that was about to be pushed. */
  const notes = () => sh(repo, 'for-each-ref', '--format=%(objectname)', 'refs/pushed/loop/').split('\n').filter(Boolean);

  /**
   * A merge job whose push arrives and which is cut off right after: the answer is lost and the repository is out of
   * reach. Returns the pushed commit, with the repository back and the hook gone.
   */
  const cutOffAfterPush = async () => {
    const hook = join(sh(wt.dir, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks'), 'pre-push');
    writeFileSync(hook, [
      '#!/bin/sh',
      'read local_ref local_sha remote_ref remote_sha',
      'git push -q --no-verify "$2" "$local_sha:$remote_ref" || exit 2',
      'mv "$2" "$2.away"',
      'exit 1',
      '',
    ].join('\n'), { mode: 0o755 });
    assert.equal((await merge()).outcome, 'error');
    renameSync(`${remote.remote}.away`, remote.remote);
    rmSync(hook);
    logged.length = 0;
    return remoteMain(remote.remote);
  };
  /** Reverts a commit of the main line with git's own revert. Returns the new tip. */
  const revert = (commit: string) => {
    const clone = tempDir('vibmngr-revert-');
    try {
      sh(clone, 'clone', '-q', remote.remote, '.');
      sh(clone, 'revert', '--no-edit', commit);
      sh(clone, 'push', '-q', 'origin', 'HEAD:main');
      return sh(clone, 'rev-parse', 'HEAD');
    } finally { rmSync(clone, { recursive: true, force: true }); }
  };
  return { remote: remote.remote, home, project, repo, head, merge, logged, notes, cutOffAfterPush, revert };
}

/** Newer work that changes line "b": the merge rebases over it, and the lines around the change are then others. */
const nearbyWork = (remote: string) => pushCommit(remote, { 'list.txt': lines('b') }, 'work near the change');

/** git's own comparison of changes, between `head` and what is new up to `tip`: '=' marks the same change. */
const marks = (repo: string, head: string, tip: string) => sh(repo, 'log', '--cherry-mark', '--right-only', '--no-merges', '--format=%m%H', `${head}...${tip}`);

/** git's own comparison does not see that `pushed` makes the change of `head`. */
const assertNotComparable = (repo: string, head: string, pushed: string) => assert.doesNotMatch(marks(repo, head, pushed), /=/);

/** git's own comparison sees `commit`, once fetched, as making the change of `head`. */
const assertSameToGit = (repo: string, head: string, commit: string) => {
  sh(repo, 'fetch', '-q', 'origin');
  assert.ok(marks(repo, head, commit).includes(`=${commit}`), 'the commit makes the same change');
};

test('cut off after the push, the lines around the change rebased, another commit on top: the pushed commit is the answer', async (t) => {
  const w = await attempted(t);
  nearbyWork(w.remote);
  const pushed = await w.cutOffAfterPush();
  assert.deepEqual(w.notes(), [pushed]);
  assertNotComparable(w.repo, w.head, pushed);
  const tip = pushCommit(w.remote, { 'other.txt': 'other\n' }, 'somebody else');
  assert.deepEqual(await w.merge(), { outcome: 'merged', sha: pushed });
  assert.equal(remoteMain(w.remote), tip, 'nothing was pushed');
  assert.ok(w.logged.includes(`${pushed.slice(0, 12)} is on main, pushed by a merge that was cut off\n`), w.logged.join(''));
  assert.deepEqual(w.notes(), []);
});

test('the same when the later commit changes the same lines: no conflict', async (t) => {
  const w = await attempted(t);
  nearbyWork(w.remote);
  const pushed = await w.cutOffAfterPush();
  const tip = pushCommit(w.remote, { 'list.txt': lines('b').replace('d\n', 'changed since\n') }, 'later work on the same line');
  assert.deepEqual(await w.merge(), { outcome: 'merged', sha: pushed });
  assert.equal(remoteMain(w.remote), tip);
});

test('a pushed commit that was reverted, after a rebase that changed the lines around it: a conflict, and it is not put back', async (t) => {
  const w = await attempted(t);
  nearbyWork(w.remote);
  const tip = w.revert(await w.cutOffAfterPush());
  assert.deepEqual(await w.merge(), { outcome: 'conflict', files: ['list.txt'], base: 'origin/main', detail: TAKEN_OUT, why: 'taken_out' });
  assert.equal(remoteMain(w.remote), tip);
});

/**
 * Puts a git in front of the real one that refuses merge-tree's `--merge-base`, as every git before 2.40 does. Returns
 * the merge-tree commands it was asked for.
 */
function olderGit(t: TestContext): () => string[] {
  const dir = tempDir('vibmngr-older-git-');
  const asked = join(dir, 'asked');
  writeFileSync(asked, '');
  writeFileSync(join(dir, 'git'), [
    '#!/bin/sh',
    `if [ "$1" = merge-tree ]; then echo "$*" >> '${asked}'; fi`,
    'for a in "$@"; do',
    '  case "$1 $a" in "merge-tree --merge-base"*) echo "error: unknown option merge-base" >&2; exit 129;; esac',
    'done',
    `PATH="\${PATH#*${delimiter}}"`,
    'exec git "$@"',
    '',
  ].join('\n'), { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${path}`;
  t.after(() => { process.env.PATH = path; rmSync(dir, { recursive: true, force: true }); });
  return () => readFileSync(asked, 'utf8').split('\n').filter(Boolean);
}

test('with a git before 2.40, a pushed commit that was reverted is a conflict too', async (t) => {
  const w = await attempted(t);
  nearbyWork(w.remote);
  const tip = w.revert(await w.cutOffAfterPush());
  const asked = olderGit(t);
  assert.throws(() => sh(w.repo, 'merge-tree', '--write-tree', `--merge-base=${w.head}`, w.head, w.head), /unknown option/, 'this git refuses the option');
  const before = asked().length;
  assert.deepEqual(await w.merge(), { outcome: 'conflict', files: ['list.txt'], base: 'origin/main', detail: TAKEN_OUT, why: 'taken_out' });
  assert.ok(asked().length > before, 'the runner used this git');
  assert.equal(remoteMain(w.remote), tip, 'nothing was pushed');
});

/** Two identical blocks, far enough apart that the same edit in either one reads as the same change to git. */
const twice = (first: string[], second: string[]) => `${lines(...first)}1\n2\n3\n4\n5\n6\n7\n${lines(...second)}`;

/** An attempt on the first of two identical blocks, pushed after unrelated newer work by a job that was then lost. */
async function attemptedTwice(t: TestContext) {
  const w = await attempted(t, twice([], []), twice(['d'], []));
  pushCommit(w.remote, { 'other.txt': 'other\n' }, 'unrelated work');
  return { ...w, pushed: await w.cutOffAfterPush() };
}

test('somebody else makes the same edit in another block afterwards: the pushed commit stays the answer', async (t) => {
  const w = await attemptedTwice(t);
  const theirs = pushCommit(w.remote, { 'list.txt': twice(['d'], ['d']) }, 'the same edit, in the other block');
  assertSameToGit(w.repo, w.head, theirs);
  assert.deepEqual(await w.merge(), { outcome: 'merged', sha: w.pushed });
  assert.equal(remoteMain(w.remote), theirs);
});

test('reverted and put back, then the same edit in another block: the commit that put it back is the answer', async (t) => {
  const w = await attemptedTwice(t);
  w.revert(w.pushed);
  const back = pushCommit(w.remote, { 'list.txt': twice(['d'], []) }, 'put back');
  const theirs = pushCommit(w.remote, { 'list.txt': twice(['d'], ['d']) }, 'the same edit, in the other block');
  assert.deepEqual(await w.merge(), { outcome: 'merged', sha: back });
  assert.equal(remoteMain(w.remote), theirs);
});

test('a commit that was pushed as it was built and then reverted: a conflict, not merged', async (t) => {
  const w = await attempted(t);
  const pushed = await w.cutOffAfterPush();
  assert.equal(pushed, w.head, 'nothing to rebase');
  const tip = w.revert(pushed);
  assert.deepEqual(await w.merge(), { outcome: 'conflict', files: ['list.txt'], base: 'origin/main', detail: TAKEN_OUT, why: 'taken_out' });
  assert.equal(remoteMain(w.remote), tip);
});

test('a push that did not arrive is not counted: the change is merged, and the commit pushed now is the answer', async (t) => {
  const w = await attempted(t);
  nearbyWork(w.remote);
  const hook = join(w.remote, 'hooks', 'pre-receive');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.equal((await w.merge()).outcome, 'error');
  rmSync(hook);
  const refused = w.notes();
  assert.ok(refused.length > 0, 'the refused commit was noted');
  const moved = pushCommit(w.remote, { 'other.txt': 'other\n' }, 'somebody else');
  const r = await w.merge();
  assert.deepEqual(r, { outcome: 'merged', sha: remoteMain(w.remote) });
  assert.ok(!refused.includes(r.sha!));
  assert.equal(sh(w.remote, 'rev-parse', 'refs/heads/main^'), moved);
  assert.equal(sh(w.remote, 'show', 'refs/heads/main:list.txt'), lines('b', 'd').trim());
  assert.deepEqual(w.notes(), []);
});

test('no note is left after a merge, or after an attempt is discarded', async (t) => {
  const merged = await attempted(t);
  assert.equal((await merged.merge()).outcome, 'merged');
  assert.equal(sh(merged.repo, 'for-each-ref', 'refs/pushed'), '');

  const w = await attempted(t);
  writeFileSync(join(w.remote, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.equal((await w.merge()).outcome, 'error');
  assert.equal(w.notes().length, 1);
  await discardAttempt(w.home, w.project, 'N-1', 1, 1000);
  assert.equal(sh(w.repo, 'for-each-ref', 'refs/pushed'), '');
});

test('a note that cannot be written: the change is still merged, with one line that says so', async (t) => {
  const w = await attempted(t);
  // A ref in the place of the folder the notes go into.
  sh(w.repo, 'update-ref', 'refs/pushed/loop', w.head);
  assert.deepEqual(await w.merge(), { outcome: 'merged', sha: w.head });
  assert.equal(remoteMain(w.remote), w.head);
  const said = w.logged.filter((line) => line.includes('could not be noted'));
  assert.equal(said.length, 1, w.logged.join(''));
  assert.match(said[0], /^[^\r\n]+\n$/);
});

test('a note that cannot be removed after the push: still merged, with one line about clearing up', async (t) => {
  const w = await attempted(t);
  writeFileSync(join(w.remote, 'hooks', 'post-receive'), `#!/bin/sh\nfind '${join(w.repo, '.git', 'refs', 'pushed')}' -type f -exec sh -c ': > "$1.lock"' sh {} \\;\n`, { mode: 0o755 });
  assert.deepEqual(await w.merge(), { outcome: 'merged', sha: w.head });
  assert.equal(w.logged.filter((line) => line.startsWith('The change is on main, but ')).length, 1, w.logged.join(''));
  assert.deepEqual(w.notes(), [w.head]);
});

test('a note that cannot be removed when the attempt is discarded is logged, and the discard goes on', async (t) => {
  const w = await attempted(t);
  writeFileSync(join(w.remote, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.equal((await w.merge()).outcome, 'error');
  const ref = sh(w.repo, 'for-each-ref', '--format=%(refname)', 'refs/pushed');
  writeFileSync(join(w.repo, '.git', `${ref}.lock`), '');
  const said: string[] = [];
  assert.equal(await discardAttempt(w.home, w.project, 'N-1', 1, 1000, (line) => { said.push(line); }), 'refs/attempts/N-1/1000');
  assert.equal(said.length, 1, said.join(''));
  assert.match(said[0], /^a note of a pushed commit could not be removed: [^\r\n]+\n$/);
  assert.equal(sh(w.repo, 'for-each-ref', 'refs/heads/loop'), '');
});
