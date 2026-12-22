// What the sandbox of one run opens and hides: the run's worktree, the parts of the clone that a commit writes to, the
// provider's sign-in and the runner's own credentials. How a sandbox is made is in runner/sandbox.ts.
//
// The runner runs git on these folders later, outside the sandbox. So a run may not change what makes git start a
// program or look somewhere else: the clone's config and hooks, the worktree's .git file, and the commondir and gitdir
// files that belong to the worktree.
import { mkdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Access, Spawner } from './adapters/types.ts';
import { git } from './git.ts';
import { spawnerWithStatus } from './sandbox.ts';
import type { Placed, SandboxOptions, SandboxStatus } from './sandbox.ts';

export interface RunSandbox {
  /** The run's worktree. */
  cwd: string;
  access: Access;
  /** The files that hold the runner's own credentials. */
  secretFiles: string[];
  /** What the run sees of its provider's sign-in. */
  signIn: Placed[];
  /** What a test replaces. */
  options?: SandboxOptions;
}

/** The Spawner for one run, and the status of the check that chose it. Throws a SandboxError when the run may not start on this machine. */
export async function spawnerForRun({ cwd, access, secretFiles, signIn, options = {} }: RunSandbox): Promise<{ spawn: Spawner; status: SandboxStatus }> {
  const worktree = realpathSync(cwd);
  const gitFolder = async (which: string) => realpathSync((await git(worktree, ['rev-parse', '--path-format=absolute', which])).out);
  const clone = await gitFolder('--git-common-dir');
  const own = await gitFolder('--git-dir'); // <clone>/worktrees/<name>
  const changes = access.mode === 'write';

  // git makes the log folder with its first entry, and a bind needs the path to exist.
  if (changes) mkdirSync(join(clone, 'logs'), { recursive: true });
  const writable = changes ? [worktree, join(clone, 'objects'), join(clone, 'refs'), join(clone, 'logs'), own] : [];
  // The first two are named because the runner's folder can be under /tmp, which is private to the run. The folder
  // around the worktree also has the settings file that an adapter may write for the run.
  const readonly = [dirname(worktree), clone, ...(changes ? [join(worktree, '.git'), join(own, 'commondir'), join(own, 'gitdir')] : [])];

  // The provider's process has to reach its model, so it always has the network. RoleRun.access.network still says what
  // the agent's tools may reach, and the adapter holds them to it: the sandbox does not.
  return spawnerWithStatus({ ...access, writable, network: true }, {
    ...options,
    extraReadonly: [...readonly, ...(options.extraReadonly ?? [])],
    extraSecrets: [...secretFiles, ...(options.extraSecrets ?? [])],
    placed: [...signIn, ...(options.placed ?? [])],
  });
}
