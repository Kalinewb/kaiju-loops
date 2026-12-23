// One damaged ref file in the runner's clone of a project, as a disk fault leaves it, makes every `git fetch` there
// fail in words that read as if the repository could not be reached. The error has to name the ref, and nothing may be
// removed or written over, because that ref may be the one that keeps somebody's work.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { GitError, RunnerHome, createWorktree, ensureClone } from '../runner/git.ts';
import { mergeAttempt } from '../runner/merge.ts';
import type { MergePayload } from '../shared/runner-api.ts';
import { makeRemote, remoteMain, sh, tempDir } from './helpers/git.ts';

function world(t: { after(fn: () => unknown): void }) {
  const remote = makeRemote();
  const root = tempDir('vibmngr-home-');
  const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  return { home, project, repo: home.repoDir(project), remote: remote.remote };
}
type World = ReturnType<typeof world>;

/** One ref in every place the runner keeps refs, each in a file of its own. */
const PLACES = [
  'refs/heads/loop/N-1-a1',
  'refs/heads/main',
  'refs/attempts/N-1/1000',
  'refs/unfinished/N-1/a1',
  'refs/merging/loop/N-1-a1',
  'refs/remotes/origin/main',
  'refs/remotes/origin/other',
];
const DAMAGE = { emptied: '', garbled: 'not a commit\n\u0000\u0001' };

/** A clone with attempt 1 of N-1 and a good ref file in each of PLACES. Returns that attempt. */
async function filled(w: World) {
  const wt = await createWorktree(w.home, w.project, 'N-1', 1);
  writeFileSync(join(wt.dir, 'done.txt'), 'done');
  sh(wt.dir, 'add', 'done.txt'); sh(wt.dir, 'commit', '-q', '-m', 'N-1');
  const sha = sh(wt.dir, 'rev-parse', 'HEAD');
  for (const ref of PLACES) {
    const file = join(w.repo, '.git', ref);
    if (existsSync(file)) continue;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${ref === 'refs/remotes/origin/main' ? wt.baseSha : sha}\n`);
  }
  return { ...wt, sha };
}

/** Every file under the clone's refs, and packed-refs, byte for byte. */
function snapshot(w: World): Record<string, string> {
  const git = join(w.repo, '.git');
  const names = readdirSync(join(git, 'refs'), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
  return Object.fromEntries([...names, join(git, 'packed-refs')].sort().map((file) => [file, readFileSync(file).toString('hex')]));
}

/** What git itself says when this clone fetches, run the way ensureClone runs it. */
function gitSays(w: World): string {
  const r = spawnSync('git', ['fetch', '--prune', 'origin', '+refs/heads/main:refs/remotes/origin/main'], { cwd: w.repo, encoding: 'utf8', env: process.env });
  assert.notEqual(r.status, 0, 'git fetch fails');
  return r.stderr.trim();
}

/** The message ensureClone fails with. */
async function failure(run: Promise<unknown>): Promise<string> {
  let message = '';
  await assert.rejects(run, (e: Error) => { assert.ok(e instanceof GitError, e.message); message = e.message; return true; });
  return message;
}

const oneLine = (text: string) => assert.doesNotMatch(text, /[\r\n\u0000\u0001]|not a commit/, 'one line, with nothing of what the file holds');

for (const ref of PLACES) {
  for (const [how, text] of Object.entries(DAMAGE)) {
    test(`${ref} ${how}: another task's working folder fails with a message that names it, and works once it is back`, async (t) => {
      const w = world(t);
      await filled(w);
      const file = join(w.repo, '.git', ref);
      const good = readFileSync(file);
      writeFileSync(file, text);
      const before = snapshot(w);

      const message = await failure(createWorktree(w.home, w.project, 'N-2', 1));
      assert.ok(message.startsWith(`git fetch failed: ${ref} is there but cannot be read: `), message);
      assert.ok(message.includes(`bad object ${ref}`), `git's own words follow: ${message}`);
      oneLine(message);
      assert.deepEqual(snapshot(w), before, 'no ref was removed, moved or rewritten');
      assert.equal(existsSync(w.home.worktreeDir(w.project, 'N-2', 1)), false);

      writeFileSync(file, good);
      const wt = await createWorktree(w.home, w.project, 'N-2', 1);
      assert.equal(sh(wt.dir, 'rev-parse', 'HEAD'), wt.baseSha);
    });
  }
}

for (const [how, text] of Object.entries(DAMAGE)) {
  test(`a merge in a clone with a ref ${how} ends as an error that names it, and merges once it is back`, async (t) => {
    const w = world(t);
    const a = await filled(w);
    const payload: MergePayload = {
      kind: 'merge', head_sha: a.sha, project_stage: 'development', project: { ...w.project, name: 'Notch' },
      task: { id: 'N-1', title: 't', body: '', hint: null, checks: [], files: [], allow_test_edits: false }, attempt: { id: 'a', n: 1, branch: a.branch },
    };
    const file = join(w.repo, '.git', 'refs', 'attempts', 'N-1', '1000');
    const good = readFileSync(file);
    writeFileSync(file, text);
    const before = snapshot(w);
    const main = remoteMain(w.remote);

    const result = await mergeAttempt(w.home, payload);
    assert.equal(result.outcome, 'error');
    assert.ok(result.outcome === 'error' && result.detail?.startsWith('git fetch failed: refs/attempts/N-1/1000 is there but cannot be read: '), JSON.stringify(result));
    assert.equal(remoteMain(w.remote), main, 'nothing was pushed');
    assert.deepEqual(snapshot(w), before);

    writeFileSync(file, good);
    assert.deepEqual(await mergeAttempt(w.home, payload), { outcome: 'merged', sha: a.sha });
  });
}

test('with several damaged refs the first in sorted order is named, and the others are counted', async (t) => {
  const w = world(t);
  await filled(w);
  for (const ref of ['refs/unfinished/N-1/a1', 'refs/heads/loop/N-1-a1', 'refs/attempts/N-1/1000']) writeFileSync(join(w.repo, '.git', ref), '');
  const message = await failure(ensureClone(w.home, w.project));
  assert.ok(message.startsWith('git fetch failed: refs/attempts/N-1/1000 is there but cannot be read (and 2 more): '), message);
  oneLine(message);
});

test('an unreachable repository with no damaged ref gives the same message as before', async (t) => {
  const w = world(t);
  await filled(w);
  // What git fetches with all the same: none of these is damage.
  const refs = join(w.repo, '.git', 'refs');
  sh(w.repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/gone');
  writeFileSync(join(refs, 'heads', 'main.lock'), '');
  writeFileSync(join(refs, 'heads', '.nfs0001'), '');
  symlinkSync('N-0', join(refs, 'attempts', 'N-0'));
  rmSync(w.remote, { recursive: true, force: true });

  assert.equal(await failure(ensureClone(w.home, w.project)), `git fetch failed: ${gitSays(w)}`);
});

test('a clone that git cannot read at all keeps the error of the fetch', async (t) => {
  const w = world(t);
  await filled(w);
  writeFileSync(join(w.repo, '.git', 'HEAD'), '');
  writeFileSync(join(w.repo, '.git', 'refs', 'heads', 'main'), '');
  // Without an address nothing is written to the clone's config, so the fetch is the first command that fails. The
  // folder around the clone is no repository, so git has no other one to answer from.
  const message = await failure(ensureClone(w.home, { ...w.project, repo_url: null }));
  assert.equal(message, `git fetch failed: ${gitSays(w)}`);
});

test('the password in the address of an unreachable repository never shows, with or without a damaged ref', async (t) => {
  const w = world(t);
  await filled(w);
  // Made up, and nothing listens on this port of this machine.
  const project = { ...w.project, repo_url: 'http://owner:made-up-password@127.0.0.1:9/project.git' };
  const plain = await failure(ensureClone(w.home, project));
  assert.doesNotMatch(plain, /made-up-password/);
  assert.doesNotMatch(plain, /cannot be read/);

  writeFileSync(join(w.repo, '.git', 'refs', 'unfinished', 'N-1', 'a1'), '');
  const before = snapshot(w);
  const message = await failure(ensureClone(w.home, project));
  assert.doesNotMatch(message, /made-up-password/);
  assert.ok(message.startsWith('git fetch failed: refs/unfinished/N-1/a1 is there but cannot be read: '), message);
  oneLine(message);
  assert.deepEqual(snapshot(w), before);
});
