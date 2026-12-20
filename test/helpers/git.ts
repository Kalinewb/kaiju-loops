// Temporary git repositories for tests. Everything lives in a temporary folder, and git never reads or writes the
// user's own git config: the identity comes from the environment, and the global and system config are switched off.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

Object.assign(process.env, {
  GIT_AUTHOR_NAME: 'Test Author', GIT_AUTHOR_EMAIL: 'author@test.invalid', GIT_COMMITTER_NAME: 'Test Committer', GIT_COMMITTER_EMAIL: 'committer@test.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
});

export const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: process.env, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function tempDir(prefix = 'vibmngr-git-') { return mkdtempSync(join(tmpdir(), prefix)); }

/** Adds a commit that writes `files` in a clone and pushes it to `main` of the remote. Returns the new commit. */
export function pushCommit(remote: string, files: Record<string, string>, message: string): string {
  const work = tempDir('vibmngr-work-');
  try {
    sh(work, 'clone', '-q', remote, '.');
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), content);
    }
    sh(work, 'add', '-A');
    sh(work, 'commit', '-q', '-m', message);
    sh(work, 'push', '-q', 'origin', 'HEAD:main');
    return sh(work, 'rev-parse', 'HEAD');
  } finally { rmSync(work, { recursive: true, force: true }); }
}

/** A bare remote with one commit on `main` (a README), the way a project's repository starts. */
export function makeRemote(): { remote: string; seed: string; root: string; close(): void } {
  const root = tempDir('vibmngr-remote-');
  const remote = join(root, 'remote.git');
  mkdirSync(remote);
  sh(remote, 'init', '-q', '--bare', '-b', 'main');
  const seed = pushCommit(remote, { 'README.md': '# Project\n' }, 'First commit');
  return { remote, seed, root, close: () => rmSync(root, { recursive: true, force: true }) };
}

/** The commit `main` points to in the remote. */
export const remoteMain = (remote: string) => sh(remote, 'rev-parse', 'refs/heads/main');
