// Installs a project's packages in one worktree, before anything that has no internet of its own needs them. The command is
// the project's own (the owner sets it, no AI role can), runs in the sandbox of a check with the network on, and everything
// hidden from a check is hidden from it.
//
// What runs with the internet on:
//   - The first install in a worktree sees the main line's files, all of them, also when the worktree already holds changes:
//     the package files, and any script the command or they call.
//   - When the change itself adds or alters package files, the command runs again on the change's committed files. That
//     does run the change's code (install scripts) with the internet on. It is the known limit; the owner's help text and
//     the job log say it, and the reviewer is told that the change changes packages.
// Every install starts from committed files only: files nobody committed are removed, ignored ones too, also in a folder
// that a commit lists as a submodule. The worktree's index is thrown away first, because the engineer may write it, and a
// mark in it could keep a file from being reset. The engineer may write the whole git folder of the worktree, so the
// marker of what is installed is read only when it is a small ordinary file.
//
// After a build the packages are installed again, also when the change leaves the package files alone: the runner writes a
// note over the marker (installAgain). The engineer can write both the marker and the packages folder. It could leave the
// marker a finished install would leave, or a package it added by hand and did not record, and the tests would pass here
// and fail for everybody else. The price is one more install for an attempt that leaves the packages alone.
//
// A project may have the command before it has any package file, and the task that adds the first one must be built. So
// while the main line holds no package file (shared/package-files.ts), an install on its files that fails, or that leaves
// files for git, does not stop the work: what it left is removed and the job log says so. This is the limit: when the change
// adds package files, the install on its files has to work, and as soon as the main line holds one, every failure stops.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { InstallSpec } from '../shared/runner-api.ts';
import { isPackageFile } from '../shared/package-files.ts';
import { runChecks } from './checks.ts';
import { hideInAddresses } from './console.ts';
import { changedFiles, cleanWorktree, git, gitList, removeInPlace, shownPath } from './git.ts';
import type { RunnerHome } from './git.ts';
import { redact } from './process.ts';
import { installSandbox } from './run-sandbox.ts';
import type { SandboxOptions } from './sandbox.ts';

export interface InstallEnv {
  home: RunnerHome;
  secretFiles?: string[];
  /** The server's data folder, hidden from the install as from a check. */
  serverData?: string;
  sandbox?: SandboxOptions;
  log: (text: string) => void;
  signal?: AbortSignal;
  /** Texts to hide in what the command prints and in why the install failed, before either is cut. */
  hide?: readonly string[];
  /** The install comes before a build, not before tests. */
  building?: boolean;
}

/**
 * Kept in the worktree's own git folder, so it goes when the worktree goes and no check can write it. A build can, so the
 * runner writes over it after every build (installAgain).
 */
const MARKER = 'vibmngr-installed';
/** What the marker says after a build. A key is 64 hex digits, so this is never one. */
const INSTALL_AGAIN = 'install again';
/** The marker holds 64 characters. Something bigger was not written here. */
const MARKER_BYTES = 200;
/** How much of the output and how many file names a failure carries, within the result's limit of 4,000 characters. */
const OUTPUT_CHARS = 3000;
const NAMES_SHOWN = 20;

const markerPath = async (dir: string) => join((await git(dir, ['rev-parse', '--absolute-git-dir'])).out, MARKER);

/** Puts `text` in the marker's place, only ever as a new file. */
function writeMarker(marker: string, text: string): void {
  removeInPlace(marker);
  writeFileSync(marker, text, { flag: 'wx' });
}

/**
 * Notes that the packages of the worktree at `dir` have to be installed again, whatever is in the marker's place. Throws
 * when it cannot, so that nothing goes on with a marker the engineer may have written.
 */
export async function installAgain(dir: string): Promise<void> {
  writeMarker(await markerPath(dir), INSTALL_AGAIN);
}

/** What the marker says was installed, or null. A link is not followed, and a named pipe, which would block, is not opened. */
function readMarker(marker: string): string | null {
  try {
    const found = lstatSync(marker);
    return found.isFile() && found.size <= MARKER_BYTES ? readFileSync(marker, 'utf8') : null;
  } catch { return null; }
}

/** The package files a commit holds, each with what is in it. */
async function packageEntries(dir: string, commit: string): Promise<string[]> {
  const list = await gitList(dir, ['ls-tree', '-r', '-z', commit]);
  return list.filter((entry) => isPackageFile(entry.slice(entry.indexOf('\t') + 1)));
}

/** The command and the package files of a commit, as one value: it changes when what would be installed changes. */
async function installedKey(dir: string, commit: string, cmd: string): Promise<string> {
  return createHash('sha256').update(JSON.stringify([cmd, await packageEntries(dir, commit)])).digest('hex');
}

/** Changed tracked files and new files git does not ignore. Submodules are not looked into: git would obey their config. */
async function leftForGit(dir: string): Promise<string[]> {
  const changed = await gitList(dir, ['diff', '--name-only', '-z', '--ignore-submodules=dirty']);
  const added = await gitList(dir, ['ls-files', '-z', '--others', '--exclude-standard']);
  return [...new Set([...changed, ...added])];
}

const sameFiles = (dir: string, commit: string) => git(dir, ['-c', 'submodule.recurse=false', 'read-tree', '--reset', '-u', commit]);

/**
 * Leaves the worktree with the files of `commit` and nothing else (its HEAD stays). Without an index git clean takes every
 * file for one nobody committed. With one it would skip a folder listed as a submodule, and whatever lies in it. A lock
 * of the index that a killed git command left goes with it.
 */
async function onlyCommitted(dir: string, commit: string): Promise<void> {
  const index = (await git(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).out;
  removeInPlace(index);
  removeInPlace(`${index}.lock`);
  await cleanWorktree(dir, '-ffdxq');
  await sameFiles(dir, commit);
}

/** Runs the command on the files of `commit` (the worktree's HEAD stays). Returns why it did not work, or null. */
async function runOn(env: InstallEnv, dir: string, head: string, commit: string, install: InstallSpec): Promise<string | null> {
  // Hidden first, cut afterwards: a cut through a key or an address leaves a part of it that is no longer recognised.
  const hidden = (text: string) => redact(hideInAddresses(text), env.hide ?? []);
  try {
    await onlyCommitted(dir, commit);
    const { result, runs } = await runChecks([{ cmd: install.cmd, expect: 'exit0' }], {
      cwd: dir, sandbox: installSandbox(env, env.building), timeoutS: install.timeout_s, signal: env.signal, log: env.log, label: 'install', hide: env.hide,
    });
    if (result.outcome !== 'passed') {
      const why = result.outcome === 'failed' ? `"${install.cmd}" ended with exit ${result.failed?.exit ?? 'unknown'}` : result.detail ?? 'the command could not run';
      const output = runs[0]?.output.slice(-OUTPUT_CHARS) ?? '';
      // Some reasons end with a full stop of their own.
      return `The project's packages could not be installed: ${hidden(why).slice(0, 600).replace(/\.+$/, '')}.${output ? ` The end of its output:\n${output}` : ''}`;
    }
    const left = await leftForGit(dir);
    if (left.length) {
      const more = left.length - NAMES_SHOWN;
      return `Installing the packages left files that git would commit: ${hidden(left.slice(0, NAMES_SHOWN).map(shownPath).join(', ')).slice(0, OUTPUT_CHARS)}${more > 0 ? ` and ${more} more` : ''}. Add them to .gitignore, or use an install command that does not write them.`;
    }
    return null;
  } finally {
    if (commit !== head) await sameFiles(dir, head);
  }
}

/**
 * Makes sure the packages of the worktree at `dir` are installed, running the project's install command only when this
 * worktree has not run it for these package files yet. Returns why it did not work (technical, at most 4,000 characters),
 * or null. A failure says nothing about the change: the caller reports a failure of the machine. Null also when a project
 * with no package files yet goes on without packages (see the top of this file).
 */
export async function installPackages(env: InstallEnv, dir: string, mainBranch: string, install: InstallSpec): Promise<string | null> {
  try {
    const marker = await markerPath(dir);
    const head = (await git(dir, ['rev-parse', 'HEAD'])).out;
    const done = readMarker(marker);
    const wanted = await installedKey(dir, head, install.cmd);
    if (done === wanted) return null;
    const base = (await git(dir, ['merge-base', head, `refs/remotes/origin/${mainBranch}`])).out;
    const touched = (await changedFiles(dir, base, head)).filter(isPackageFile);
    const mainHasNone = !(await packageEntries(dir, base)).length;

    const run = async (commit: string): Promise<string | null> => {
      // Gone first: an install that stops half way must not count as done.
      removeInPlace(marker);
      const failed = await runOn(env, dir, head, commit, install);
      if (!failed) {
        const key = await installedKey(dir, commit, install.cmd);
        // Removed again first: without a sandbox the command could have put something in its place.
        writeMarker(marker, key);
        return null;
      }
      // A job that was stopped stays stopped.
      if (commit !== base || !mainHasNone || env.signal?.aborted) return failed;
      await onlyCommitted(dir, head);
      env.log(`${failed}\ninstall: this project has no package files yet, so the work goes on without packages\n`);
      return null;
    };

    // After a build the marker says so (installAgain), and the log says why the same packages are installed twice.
    const again = done === INSTALL_AGAIN;
    let failed: string | null = null;
    if (done === null || !touched.length) {
      const what = again ? 'installing the packages the main line asks for again, because the build may have changed them' : 'installing the packages the main line asks for';
      env.log(`install: ${what}, on the main line's files, with the internet on\n`);
      failed = await run(base);
    }
    if (!failed && touched.length) {
      env.log(`install: this change adds or changes packages (${touched.slice(0, NAMES_SHOWN).map(shownPath).join(', ')}). Installing again${again ? ', also because the build may have changed them' : ''}: this runs the changed package files with the internet on\n`);
      failed = await run(head);
    }
    if (failed) env.log(`${failed}\n`);
    return failed;
  } catch (e) {
    const failed = redact(hideInAddresses(`The project's packages could not be installed: ${(e as Error).message}`), env.hide ?? []).slice(0, 4000);
    env.log(`${failed}\n`);
    return failed;
  }
}
