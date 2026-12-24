// Later work that changes the same lines as one part of an attempt makes git's trial merge clash, and it cannot be told
// whether that part is still there. That must not hide that another part was taken back out: the files that do not
// clash are still looked at, so that a task is never called merged while a part of it is missing.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { mergeAttempt } from '../runner/merge.ts';
import type { MergePayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';

const PART = 'Part of this change was already on main and has been taken back out since, so it was not merged.';
const PLAIN = ['built.txt', 'more.txt', 'rest.txt'] as const;
const ODD = ['the first fïle.txt', 'the sécond file.txt', 'rest.txt'] as const;
/** Lines enough for git to know a file again under another name. */
const LINES = 'one\ntwo\nthree\nfour\nfive\nsix\n';

const write = (dir: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
};

/**
 * An attempt of one commit for each of `commits`, on a main line that holds `before`. The main line has not moved since:
 * each test adds its own newer work.
 */
async function attempted(t: TestContext, commits: Record<string, string>[], before?: Record<string, string>) {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const home = new RunnerHome(root);
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  if (before) pushCommit(remote.remote, before, 'what was there before');
  const project = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  const wt = await createWorktree(home, project, 'N-1', 1);
  for (const [i, files] of commits.entries()) {
    write(wt.dir, files);
    sh(wt.dir, 'add', '-A'); sh(wt.dir, 'commit', '-q', '-m', `the change, part ${i + 1}`);
  }
  const payload: MergePayload = {
    kind: 'merge', head_sha: sh(wt.dir, 'rev-parse', 'HEAD'), project_stage: 'development',
    project: { ...project, name: 'Notch' },
    task: { id: 'N-1', title: 't', body: '', hint: null, checks: [], files: [], allow_test_edits: false }, attempt: { id: 'a', n: 1, branch: 'loop/N-1-a1' },
  };
  const logged: string[] = [];
  const merge = () => mergeAttempt(home, payload, (line) => { logged.push(line); });
  /** Another task's commit that makes the same change as one of the attempt's. */
  const sameByAnother = (files: Record<string, string>) => pushCommit(remote.remote, files, 'the same change, by another task');
  const later = (files: Record<string, string>) => pushCommit(remote.remote, files, 'later work');
  /** Does `work` in a fresh copy of the main line and pushes it. Returns the new commit. */
  const onCopy = (work: (clone: string) => void) => {
    const clone = tempDir('vibmngr-later-');
    try {
      sh(clone, 'clone', '-q', remote.remote, '.');
      work(clone);
      sh(clone, 'push', '-q', 'origin', 'HEAD:main');
      return sh(clone, 'rev-parse', 'HEAD');
    } finally { rmSync(clone, { recursive: true, force: true }); }
  };
  const revert = (commit: string) => onCopy((clone) => { sh(clone, 'revert', '--no-edit', commit); });
  /** A file as the remote's main line has it; null when it is not there. */
  const onMain = (path: string) => sh(remote.remote, 'ls-tree', '--name-only', 'main', '--', path) ? sh(remote.remote, 'show', `main:${path}`) : null;
  return { remote: remote.remote, merge, logged, sameByAnother, later, onCopy, revert, onMain };
}

/** Three commits of one file each, the first two made by another task too, and the first one's file changed since. */
async function threeParts(t: TestContext, [a, b, c]: readonly [string, string, string]) {
  const w = await attempted(t, [{ [a]: 'built\n' }, { [b]: 'more\n' }, { [c]: 'rest\n' }]);
  w.sameByAnother({ [a]: 'built\n' });
  const second = w.sameByAnother({ [b]: 'more\n' });
  const tip = w.later({ [a]: 'changed since\n' });
  return { ...w, second, tip };
}

const takenOut = (files: readonly string[]) => ({ outcome: 'conflict', files: [...files].sort(), base: 'origin/main', detail: PART, why: 'taken_out' });
const sorted = (result: Awaited<ReturnType<typeof mergeAttempt>>) => (result.outcome === 'conflict' ? { ...result, files: [...(result.files ?? [])].sort() } : result);

for (const [name, files] of [['', PLAIN], [', with spaces and other letters in the names', ODD]] as const) {
  test(`one part's file changed by later work and another part reverted: a conflict, and nothing is pushed${name}`, async (t) => {
    const w = await threeParts(t, files);
    const tip = w.revert(w.second);
    assert.deepEqual(sorted(await w.merge()), takenOut(files));
    assert.equal(remoteMain(w.remote), tip);
    assert.ok(w.logged.includes(`${PART}\n`), w.logged.join(''));
  });
}

test('one part\'s file changed by later work and nothing taken out: merged', async (t) => {
  const w = await threeParts(t, PLAIN);
  assert.deepEqual(await w.merge(), { outcome: 'merged', sha: remoteMain(w.remote) });
  assert.equal(w.onMain('built.txt'), 'changed since');
  assert.equal(w.onMain('more.txt'), 'more');
  assert.equal(w.onMain('rest.txt'), 'rest');
});

test('two files that clash and nothing else missing: merged', async (t) => {
  const w = await threeParts(t, ODD);
  w.later({ [ODD[1]]: 'changed too\n' });
  assert.deepEqual(await w.merge(), { outcome: 'merged', sha: remoteMain(w.remote) });
  assert.equal(w.onMain(ODD[0]), 'changed since');
  assert.equal(w.onMain(ODD[1]), 'changed too');
  assert.equal(w.onMain('rest.txt'), 'rest');
});

test('asked again after the conflict: the same answer, and nothing is pushed', async (t) => {
  const w = await threeParts(t, PLAIN);
  const tip = w.revert(w.second);
  const first = await w.merge();
  assert.deepEqual(sorted(first), takenOut(PLAIN));
  assert.deepEqual(await w.merge(), first);
  assert.equal(remoteMain(w.remote), tip);
});

for (const reverted of [true, false]) {
  test(`one part's file renamed and changed by later work, ${reverted ? 'another part reverted: a conflict' : 'nothing taken out: merged'}`, async (t) => {
    const mine = { 'old.txt': LINES.replace('two', 'mine') };
    const w = await attempted(t, [mine, { 'more.txt': 'more\n' }, { 'rest.txt': 'rest\n' }], { 'old.txt': LINES });
    w.sameByAnother(mine);
    const second = w.sameByAnother({ 'more.txt': 'more\n' });
    let tip = w.onCopy((clone) => {
      sh(clone, 'mv', 'old.txt', 'new.txt');
      write(clone, { 'new.txt': LINES.replace('two', 'theirs') });
      sh(clone, 'add', '-A'); sh(clone, 'commit', '-q', '-m', 'renamed and changed');
    });
    if (reverted) tip = w.revert(second);
    const result = await w.merge();
    if (reverted) {
      assert.deepEqual(sorted(result), takenOut(['more.txt', 'old.txt', 'rest.txt']));
      assert.equal(remoteMain(w.remote), tip);
    } else {
      assert.deepEqual(result, { outcome: 'merged', sha: remoteMain(w.remote) });
      assert.equal(w.onMain('old.txt'), null);
      assert.equal(w.onMain('rest.txt'), 'rest');
    }
  });
}

test('a folder of the change that later work replaced with a file is a clash, not a part taken out', async (t) => {
  const mine = { 'docs/page.txt': 'page\n' };
  const w = await attempted(t, [mine, { 'rest.txt': 'rest\n' }]);
  w.sameByAnother(mine);
  w.onCopy((clone) => {
    sh(clone, 'rm', '-q', '-r', 'docs');
    write(clone, { docs: 'now one file\n' });
    sh(clone, 'add', '-A'); sh(clone, 'commit', '-q', '-m', 'one file in place of the folder');
  });
  assert.deepEqual(await w.merge(), { outcome: 'merged', sha: remoteMain(w.remote) });
  assert.equal(w.onMain('docs'), 'now one file');
  assert.equal(w.onMain('rest.txt'), 'rest');
});
