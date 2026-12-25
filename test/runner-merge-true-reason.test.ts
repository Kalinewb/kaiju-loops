// A merge that is stopped says what really stopped it: only files that clash are a conflict, and a push that was refused
// three times blames a moving main line only when the line moved.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { mergeAttempt } from '../runner/merge.ts';
import type { MergePayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';

function world() {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  const payload = (head: string): MergePayload => ({
    kind: 'merge', head_sha: head, project_stage: 'development',
    project: { ...project, name: 'Notch' },
    task: { id: 'N-1', title: 't', body: '', hint: null, checks: [], files: [], allow_test_edits: false }, attempt: { id: 'a', n: 1, branch: 'loop/N-1-a1' },
  });
  const attempt = async (file: string, text: string) => {
    const wt = await createWorktree(home, project, 'N-1', 1);
    writeFileSync(join(wt.dir, file), text); sh(wt.dir, 'add', '-A'); sh(wt.dir, 'commit', '-q', '-m', `edit ${file}`);
    return { wt, head: sh(wt.dir, 'rev-parse', 'HEAD') };
  };
  const hook = (dir: string, name: string, script: string) => writeFileSync(join(dir, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const logged: string[] = [];
  return {
    remote, home, payload, attempt, logged, log: (t: string) => { logged.push(t); },
    /** A hook of the repository the project pushes to. */
    serverHook: (script: string) => hook(join(remote.remote, 'hooks'), 'pre-receive', script),
    hook,
    close() { remote.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

test('a rebase that stops without a clashing file is an error with the reason, not a conflict', async (t) => {
  const w = world(); t.after(w.close);
  const { wt, head } = await w.attempt('built.txt', 'built\n');
  const theirs = pushCommit(w.remote.remote, { 'other.txt': 'other\n' }, 'someone else');
  const hooks = sh(wt.dir, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks');
  w.hook(hooks, 'pre-rebase', 'echo "the rebase rule says not today"\nexit 1');
  const r = await mergeAttempt(w.home, w.payload(head), w.log);
  assert.equal(r.outcome, 'error');
  assert.match(r.detail!, /No file clashes, and nothing was pushed/);
  assert.match(r.detail!, /the rebase rule says not today/);
  assert.ok(w.logged.join('').includes(r.detail!), 'the job log holds the same line');
  assert.equal(remoteMain(w.remote.remote), theirs);
  for (const state of ['rebase-merge', 'rebase-apply']) assert.equal(existsSync(sh(wt.dir, 'rev-parse', '--path-format=absolute', '--git-path', state)), false);
  assert.equal(sh(wt.dir, 'status', '--porcelain'), '');

  rmSync(join(hooks, 'pre-rebase'));
  assert.equal((await mergeAttempt(w.home, w.payload(head))).outcome, 'merged');
});

test('a real clash is still a conflict with its files', async (t) => {
  const w = world(); t.after(w.close);
  const { head } = await w.attempt('README.md', 'mine\n');
  pushCommit(w.remote.remote, { 'README.md': 'theirs\n' }, 'edit the same file');
  const r = await mergeAttempt(w.home, w.payload(head), w.log);
  assert.deepEqual(r, { outcome: 'conflict', files: ['README.md'], base: 'origin/main' });
  assert.match(w.logged.join(''), /conflict in README\.md/);
});

test('a server that refuses while the main line stands still is not called a moving main line', async (t) => {
  const w = world(); t.after(w.close);
  const { head } = await w.attempt('built.txt', 'built\n');
  w.serverHook('echo "main is protected: ask the owner" >&2\nexit 1');
  const r = await mergeAttempt(w.home, w.payload(head), w.log);
  assert.equal(r.outcome, 'error');
  assert.match(r.detail!, /^The push to main was refused 3 times, although the main line did not move: /);
  assert.match(r.detail!, /main is protected: ask the owner/);
  assert.doesNotMatch(r.detail!, /kept moving/);
  const refusals = w.logged.filter((l) => l.startsWith('push refused'));
  assert.equal(refusals.length, 3);
  for (const line of refusals) assert.match(line, /main is protected: ask the owner/);
  assert.equal(remoteMain(w.remote.remote), w.remote.seed);
});

test('a main line that moves before each push is still called a moving main line', async (t) => {
  const w = world(); t.after(w.close);
  const { head } = await w.attempt('built.txt', 'built\n');
  // Git keeps a hook from moving a ref while the pushed objects are set aside, so the hook leaves that state first.
  w.serverHook([
    'unset GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'git update-ref refs/heads/main "$(git commit-tree "refs/heads/main^{tree}" -p refs/heads/main -m moved)"',
    'exit 1',
  ].join('\n'));
  const r = await mergeAttempt(w.home, w.payload(head), w.log);
  assert.deepEqual(r, { outcome: 'error', detail: 'The push to main was refused 3 times because the main line kept moving.', cause: 'main_moving' });
  assert.equal(sh(w.remote.remote, 'rev-list', '--count', 'refs/heads/main'), '4', 'the line moved once before each try');
});

test('when the last look at the main line fails, the reason is given without a word about the line', async (t) => {
  const w = world(); t.after(w.close);
  const { head } = await w.attempt('built.txt', 'built\n');
  // At the third push the repository is moved away, so the look that follows finds nothing.
  w.serverHook('echo x >> tries\necho "not allowed here" >&2\nif [ "$(wc -l < tries)" -ge 3 ]; then mv "$PWD" "$PWD.gone"; fi\nexit 1');
  const r = await mergeAttempt(w.home, w.payload(head), w.log);
  assert.equal(r.outcome, 'error');
  assert.match(r.detail!, /^The push to main was refused 3 times: /);
  assert.match(r.detail!, /not allowed here/);
  assert.doesNotMatch(r.detail!, /main line/);
});

test('a long reason is cut to 4,000 characters and keeps its end', async (t) => {
  const w = world(); t.after(w.close);
  const { head } = await w.attempt('built.txt', 'built\n');
  w.serverHook(`printf '%s\\n' ${'x'.repeat(10_000)} >&2\nexit 1`);
  const r = await mergeAttempt(w.home, w.payload(head));
  assert.equal(r.outcome, 'error');
  assert.equal(r.detail!.length, 4000);
  assert.match(r.detail!, /refused 3 times, although the main line did not move/);
  assert.match(r.detail!, /error: failed to push some refs to '[^']*'$/);
});
