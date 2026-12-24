// The computers that run the work have the git of their system, and an older one refuses options a newer one knows. A
// failure of git is then no answer: a change that was taken back out must never be called merged. A small `git` script
// in front of the real one on PATH plays the older git.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { mergeAttempt } from '../runner/merge.ts';
import type { MergePayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';

const REAL_GIT = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
const NOT_CHECKED = 'It could not be checked whether the change is still on the main line, so nothing more was pushed. Git said: ';
const TAKEN_OUT = 'This change was already on main and has been taken back out since, so it was not merged.';

/**
 * Until the test ends, `git` is a script that fails with `says` and `code` when an argument matches the shell pattern
 * `refused`, and runs the real git otherwise.
 */
function olderGit(t: TestContext, refused: string, says = 'error: unknown option', code = 129) {
  const bin = tempDir('vibmngr-old-git-'); const path = process.env.PATH;
  writeFileSync(join(bin, 'git'), [
    '#!/bin/sh',
    'for a in "$@"; do',
    '  case "$a" in',
    `    ${refused}) echo "${says}" >&2; exit ${code};;`,
    '  esac',
    'done',
    `exec "${REAL_GIT}" "$@"`,
    '',
  ].join('\n'), { mode: 0o755 });
  process.env.PATH = `${bin}${delimiter}${path}`;
  t.after(() => { process.env.PATH = path; rmSync(bin, { recursive: true, force: true }); });
}

/** Git 2.39 (Debian 12): merge-tree cannot be told where two commits part. */
const git239 = (t: TestContext) => olderGit(t, '--merge-base|--merge-base=*', "error: unknown option \\`merge-base'");
/** Git before 2.38: merge-tree cannot work out a result at all. */
const git237 = (t: TestContext) => olderGit(t, '--write-tree|--merge-base|--merge-base=*', "error: unknown option \\`write-tree'");

/** An attempt of one commit, and newer work on the main line, so that the merge rebases it. */
async function attempted(t: TestContext) {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const home = new RunnerHome(root);
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const project = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  const wt = await createWorktree(home, project, 'N-1', 1);
  writeFileSync(join(wt.dir, 'built.txt'), 'built\n');
  sh(wt.dir, 'add', '-A'); sh(wt.dir, 'commit', '-q', '-m', 'the change');
  const head = sh(wt.dir, 'rev-parse', 'HEAD');
  const payload: MergePayload = {
    kind: 'merge', head_sha: head, project_stage: 'development',
    project: { ...project, name: 'Notch' },
    task: { id: 'N-1', title: 't', body: '', hint: null, checks: [], files: [], allow_test_edits: false }, attempt: { id: 'a', n: 1, branch: 'loop/N-1-a1' },
  };
  const logged: string[] = [];
  const merge = (hide?: string[]) => mergeAttempt(home, payload, (line) => { logged.push(line); }, undefined, undefined, hide);
  pushCommit(remote.remote, { 'other.txt': 'other\n' }, 'newer work');
  /** Reverts a commit of the main line with git's own revert. Returns the new commit. */
  const revert = (commit: string) => {
    const clone = tempDir('vibmngr-revert-');
    try {
      sh(clone, 'clone', '-q', remote.remote, '.');
      sh(clone, 'revert', '--no-edit', commit);
      sh(clone, 'push', '-q', 'origin', 'HEAD:main');
      return sh(clone, 'rev-parse', 'HEAD');
    } finally { rmSync(clone, { recursive: true, force: true }); }
  };
  /** A first merge job whose push arrives, and which ends without knowing it. Returns the pushed commit. */
  const pushUnanswered = async () => {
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
    const pushed = remoteMain(remote.remote);
    assert.notEqual(pushed, head, 'the attempt was rebased');
    return pushed;
  };
  /** The attempt's files are there, at the commit that was built. */
  const kept = () => {
    assert.equal(existsSync(join(wt.dir, 'built.txt')), true);
    assert.equal(sh(wt.dir, 'rev-parse', 'HEAD'), head);
  };
  return { remote: remote.remote, merge, logged, revert, pushUnanswered, kept };
}

test('git 2.39: a pushed change that was taken back out is a conflict, not merged', async (t) => {
  const w = await attempted(t);
  const tip = w.revert(await w.pushUnanswered());
  git239(t);
  assert.deepEqual(await w.merge(), { outcome: 'conflict', files: ['built.txt'], base: 'origin/main', detail: TAKEN_OUT, why: 'taken_out' });
  assert.equal(remoteMain(w.remote), tip);
});

test('git 2.39: a pushed change that is still there is merged with its own commit', async (t) => {
  const w = await attempted(t);
  const pushed = await w.pushUnanswered();
  const tip = pushCommit(w.remote, { 'later.txt': 'later\n' }, 'later work');
  git239(t);
  assert.deepEqual(await w.merge(), { outcome: 'merged', sha: pushed });
  assert.equal(remoteMain(w.remote), tip);
});

test('later work on the same lines still counts as the change being there', async (t) => {
  const w = await attempted(t);
  const pushed = await w.pushUnanswered();
  const tip = pushCommit(w.remote, { 'built.txt': 'changed since\n' }, 'later work');
  git239(t);
  assert.deepEqual(await w.merge(), { outcome: 'merged', sha: pushed });
  assert.equal(remoteMain(w.remote), tip);
});

test('git that cannot check a pushed change: an error with git\'s reason, and nothing is pushed', async (t) => {
  const w = await attempted(t);
  const tip = w.revert(await w.pushUnanswered());
  git237(t);
  assert.deepEqual(await w.merge(), { outcome: 'error', detail: `${NOT_CHECKED}error: unknown option \`write-tree'` });
  assert.equal(remoteMain(w.remote), tip);
  w.kept();
});

test('git that cannot check a change the rebase skipped: an error, and the attempt\'s commit is kept', async (t) => {
  const w = await attempted(t);
  const tip = w.revert(pushCommit(w.remote, { 'built.txt': 'built\n' }, 'the same change, by another task'));
  git237(t);
  assert.deepEqual(await w.merge(), { outcome: 'error', detail: `${NOT_CHECKED}error: unknown option \`write-tree'` });
  assert.equal(remoteMain(w.remote), tip);
  w.kept();
});

test('a key in git\'s error output is hidden in the detail', async (t) => {
  const w = await attempted(t);
  const tip = w.revert(await w.pushUnanswered());
  const key = 'made-up-key-for-this-test-0123456789';
  olderGit(t, '--write-tree', `fatal: refused with ${key}`, 128);
  const answer = await w.merge([key]);
  assert.equal(answer.outcome, 'error');
  const detail = (answer as { detail: string }).detail;
  assert.ok(detail.startsWith(`${NOT_CHECKED}fatal: refused with `), detail);
  assert.ok(!detail.includes(key), detail);
  assert.equal(remoteMain(w.remote), tip);
});

test('a failure while looking for the commit to name leaves the merge merged, with one line in the log', async (t) => {
  const w = await attempted(t);
  const pushed = await w.pushUnanswered();
  const back = w.revert(w.revert(pushed));
  // Only the look at the commit before a later one names a commit with `^`.
  olderGit(t, '*^', 'fatal: no answer', 128);
  assert.deepEqual(await w.merge(), { outcome: 'merged', sha: pushed });
  assert.equal(remoteMain(w.remote), back);
  const lines = w.logged.filter((line) => line.includes('fatal: no answer'));
  assert.equal(lines.length, 1, w.logged.join(''));
  assert.match(lines[0], /could not be checked, so the pushed one is named: .*fatal: no answer\n$/);
});
