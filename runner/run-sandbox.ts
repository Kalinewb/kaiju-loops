// What the sandbox of one run or one check opens and hides: the run's worktree, the parts of the clone that a commit
// writes to, the provider's sign-in, the runner's own credentials and folders, and the server's data. How a sandbox is
// made is in runner/sandbox.ts.
//
// The runner runs git on these folders later, outside the sandbox. So nothing that runs inside may change what makes git
// start a program or look somewhere else: the clone's config and hooks, the worktree's .git file, and the commondir and
// gitdir files that belong to the worktree.
//
// The runner's folders hold other projects' clones and files, and the server's data folder can be on the same computer.
// They are all hidden, and only what the run or check works on is put back.
import { existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Access, Spawner } from './adapters/types.ts';
import type { InstallSpec } from '../shared/runner-api.ts';
import type { CheckSandbox } from './checks.ts';
import { git } from './git.ts';
import type { RunnerHome } from './git.ts';
import { spawnerWithStatus } from './sandbox.ts';
import type { Placed, SandboxOptions, SandboxStatus } from './sandbox.ts';

export interface RunSandbox {
  /** The run's worktree. */
  cwd: string;
  /** The runner's folder, whose clones and worktrees are not this run's to see. */
  runnerHome: RunnerHome;
  access: Access;
  /** The files that hold the runner's own credentials. */
  secretFiles: string[];
  /** The server's data folder as the server gave it (runner/index.ts), hidden when it is on this computer. */
  serverData?: string;
  /** What the run sees of its provider's sign-in. */
  signIn: Placed[];
  /** What a test replaces. */
  options?: SandboxOptions;
}

/** Where server/index.ts keeps its data when VIBMNGR_DATA does not say. */
const DEFAULT_SERVER_DATA = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'data');

/** Everything kept from a run or a check besides the keys and sign-ins that runner/sandbox.ts hides by itself. */
export function hiding(home: RunnerHome, secretFiles: string[], options: SandboxOptions, serverData?: string): string[] {
  // The first two are there as soon as any task has files. The others are made now: a folder that appears after the
  // sandbox was set up would not be hidden from it.
  const scratch = ['talks', 'spool', 'cache'].map((name) => resolve(home.root, name));
  for (const path of scratch) mkdirSync(path, { recursive: true });
  const own = [resolve(home.root, 'repos'), resolve(home.root, 'worktrees'), ...scratch];
  // An installed runner has no VIBMNGR_DATA and is not beside the server's code, so what the server said counts too.
  const data = [process.env.VIBMNGR_DATA, DEFAULT_SERVER_DATA, serverData].flatMap((path) => (path ? [resolve(path)] : []));
  return [...secretFiles, ...own, ...data, ...(options.extraSecrets ?? [])];
}

/** The worktree at `cwd`, the clone it belongs to and the worktree's own git folder. */
async function gitFolders(cwd: string): Promise<{ worktree: string; clone: string; own: string }> {
  const worktree = realpathSync(cwd);
  const gitFolder = async (which: string) => realpathSync((await git(worktree, ['rev-parse', '--path-format=absolute', which])).out);
  return { worktree, clone: await gitFolder('--git-common-dir'), own: await gitFolder('--git-dir') }; // <clone>/worktrees/<name>
}

/**
 * The files and folders beside a worktree that are this run's own: the name starts with a dot and holds the worktree's
 * folder name between '-' marks. An adapter writes the settings file of its run in one. No worktree has a name that starts
 * with a dot (safeName in runner/git.ts), and other runs' folders are left out. One that is gone by now is left out too:
 * bwrap cannot bind a path that is not there.
 */
function beside(worktree: string): string[] {
  const own = `-${basename(worktree)}-`;
  return readdirSync(dirname(worktree))
    .filter((name) => name.startsWith('.') && name.includes(own))
    .map((name) => join(dirname(worktree), name))
    .filter((path) => existsSync(path));
}

/** The Spawner for one run, and the status of the check that chose it. Throws a SandboxError when the run may not start on this machine. */
export async function spawnerForRun({ cwd, runnerHome, access, secretFiles, serverData, signIn, options = {} }: RunSandbox): Promise<{ spawn: Spawner; status: SandboxStatus }> {
  const { worktree, clone, own } = await gitFolders(cwd);
  const changes = access.mode === 'write';

  // git makes the log folder with its first entry, and a bind needs the path to exist.
  if (changes) mkdirSync(join(clone, 'logs'), { recursive: true });
  const writable = changes ? [worktree, join(clone, 'objects'), join(clone, 'refs'), join(clone, 'logs'), own] : [];
  // The clone is named because the runner's folders are hidden, and so is the worktree when the run may not write there.
  const readonly = [clone, ...(changes ? [join(worktree, '.git'), join(own, 'commondir'), join(own, 'gitdir')] : [worktree])];

  // The provider's process has to reach its model, so it always has the network. RoleRun.access.network still says what
  // the agent's tools may reach, and the adapter holds them to it: the sandbox does not.
  return spawnerWithStatus({ ...access, writable, network: true }, {
    ...options,
    extraReadonly: [...readonly, ...(options.extraReadonly ?? [])],
    extraSecrets: hiding(runnerHome, secretFiles, options, serverData),
    placed: [...signIn, ...(options.placed ?? [])],
    lateReadonly: () => beside(worktree),
  });
}

/**
 * The home folder is read-only in the sandbox, so a check that installs packages gets its cache in the private /tmp.
 * Each command has its own /tmp, so nothing is kept from one to the next.
 */
const CHECK_CACHES: Record<string, string> = {
  npm_config_cache: '/tmp/cache/npm',
  npm_config_store_dir: '/tmp/cache/pnpm', // pnpm
  YARN_CACHE_FOLDER: '/tmp/cache/yarn',
  BUN_INSTALL_CACHE_DIR: '/tmp/cache/bun',
  PIP_CACHE_DIR: '/tmp/cache/pip',
  UV_CACHE_DIR: '/tmp/cache/uv',
};

/** What a command that runs in a task's folder is started with: a check, or the project's install command. */
function commandSandbox({ home, secretFiles = [], serverData, sandbox: options = {} }: SandboxFacts, network: boolean, checks: boolean, note: (sandboxed: boolean) => string | undefined): CheckSandbox {
  return async (cwd) => {
    const { worktree, clone } = await gitFolders(cwd);
    const { spawn, status } = spawnerWithStatus({ mode: 'write', writable: [worktree], tools: [], network }, {
      ...options,
      checks,
      extraReadonly: [clone, join(worktree, '.git'), ...(options.extraReadonly ?? [])],
      extraSecrets: hiding(home, secretFiles, options, serverData),
    });
    const said = note(status.sandboxed);
    if (!status.sandboxed) return { spawn, status, note: said };
    return { spawn: (command, args, o) => spawn(command, args, { ...o, env: { ...o.env, ...CHECK_CACHES } }), status, note: said };
  };
}

export interface SandboxFacts { home: RunnerHome; secretFiles?: string[]; serverData?: string; sandbox?: SandboxOptions }

/**
 * The sandbox of a task's checks. A check may write in its worktree and in its private /tmp, and may read the clone.
 * It may not write the clone (its config and hooks, and the worktree's own git folder, are in it) or the worktree's .git
 * file. It gets no provider's sign-in. On Linux without a sandbox nothing runs, unless allowUnsandboxed says otherwise.
 * With an install command the packages are there before the checks run, so they get no network (the loopback address
 * still works). Without one a check may have to install them, so the network stays on.
 */
export function checkSandbox(facts: SandboxFacts, install?: InstallSpec): CheckSandbox {
  return commandSandbox(facts, !install, true, (sandboxed) => {
    if (!install) return 'the internet is on: this project does not say how its packages are installed, so a check may have to install them';
    if (!sandboxed) return 'the internet is on: this machine has no sandbox, so nothing can close it';
    return 'no internet: the project\'s packages are installed before the checks';
  });
}

/**
 * The sandbox of the project's install command (runner/install.ts): a check's, with the network on. A refusal speaks of
 * the tests, which the install is for, except before a build, where it is the AI that is not started.
 */
export const installSandbox = (facts: SandboxFacts, building = false): CheckSandbox => commandSandbox(facts, true, !building, () => undefined);
