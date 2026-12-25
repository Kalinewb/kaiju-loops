// The runner's git: one clone per project, one worktree per attempt on `loop/<task>-a<n>`, and a safety net for
// discarded attempts under `refs/attempts/<task>/<time>` (kept for 14 days). `refs/unfinished/<task>/a<n>` names what
// attempt n kept, so that the attempt after it can go on from it. While an attempt that goes on is being set up, its own
// name stands for the work of the one before, so that it is not lost with an attempt whose engineer never started. Where
// that name cannot be removed, it is pointed at the attempt's starting commit, which passes nothing on (dropPassedOn).
// Layout under the runner's home:
//   repos/<project>/                      the clone (no files checked out; worktrees do the work)
//   worktrees/<project>/<task>-a<n>/      one attempt's files
//   building/<project>/<task>-a<n>        there while the engineer of that attempt is at work
//   worktrees/<project>/.saved.<random>/  copies of installed files, only while kept work is written (resumeWork)
// The runner only ever reads the user's git config; it never writes it (a clone's own config is the runner's to write). Commits it makes itself use the author and
// committer from the environment (GIT_AUTHOR_NAME and friends), with a plain default when none is set.
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { printError } from './console.ts';
import { exec, gitEnv, serial } from './process.ts';
import { shownPath } from '../shared/shown-path.ts';
import type { CleanStart } from '../shared/runner-api.ts';

export { gitEnv };
export { shownPath } from '../shared/shown-path.ts';

export const KEEP_ATTEMPTS_MS = 14 * 24 * 60 * 60 * 1000;

export class GitError extends Error {
  args: string[];
  stderr: string;
  constructor(message: string, args: string[], stderr: string) { super(message); this.args = args; this.stderr = stderr; }
}

/** A ref whose file is there and that git cannot read. */
class UnreadableRef extends GitError {}

/** A name that is safe as a folder: the runner does not trust what the server sends for paths. */
export const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_') || '_';

/**
 * Runs git and returns its output; a non-zero exit throws a GitError with git's own words. `out` has no white space at its
 * ends; `raw` is the output as it came, for a list whose names must stay as they are.
 *
 * Of an output longer than the limit (`maxBytes`, else GIT_KEPT) only the end is kept. An error output that fills the limit
 * therefore loses its first line too: the cut may have gone through a key, and the rest of a key is no longer recognised by
 * the callers that hide keys. LEFT_OUT stands where it was, in the message, `stderr` and `err`. `out` and `raw` are data and
 * stay as they are.
 */
export async function git(cwd: string | undefined, args: string[], o: { env?: Record<string, string>; timeoutMs?: number; allowFail?: boolean; maxBytes?: number } = {}): Promise<{ out: string; raw: string; code: number | null; err: string }> {
  // While `worktree add` works, the new record is locked with a text git translates. removeLeftoverCheckouts looks for the
  // English one.
  const language: Record<string, string> = args[0] === 'worktree' && args[1] === 'add' ? { LC_ALL: 'C' } : {};
  const limit = o.maxBytes ?? GIT_KEPT;
  const r = await exec('git', args, { cwd, env: gitEnv({ ...o.env, ...language }), timeoutMs: o.timeoutMs ?? 5 * 60_000, maxBytes: limit });
  const stderr = r.stderr.length < limit ? r.stderr : afterCutLine(r.stderr);
  if (!o.allowFail && r.code !== 0) throw new GitError(`git ${args[0]} failed: ${(r.error ?? stderr.trim()) || `exit ${r.code}`}`, args, stderr);
  return { out: r.stdout.trim(), raw: r.stdout, code: r.code, err: stderr };
}

const GIT_KEPT = 256 * 1024;
const LEFT_OUT = "The start of git's output was left out because it was too long.";

/** A cut error output without its first line, which ends at \n or at \r (git's progress). */
function afterCutLine(kept: string): string {
  const end = kept.search(/[\r\n]/);
  return end < 0 ? LEFT_OUT : `${LEFT_OUT}\n${kept.slice(end + 1)}`;
}

const MANY_BYTES = 64 * 1024 * 1024;

/**
 * Runs a git command whose names each end in a NUL (`-z`) and returns them exactly as git gave them. Use it for every
 * list of names: `out` of git() loses the white space at its ends, and of a long output only the end is kept. Throws a
 * GitError when the list is longer than `maxBytes`, so that no part of a list is ever taken for the whole.
 */
export async function gitList(cwd: string, args: string[], o: { env?: Record<string, string>; timeoutMs?: number; maxBytes?: number } = {}): Promise<string[]> {
  const max = o.maxBytes ?? MANY_BYTES;
  // One more than the limit: only an output that was too long fills it, so a list that just fits is whole.
  const { raw, err } = await git(cwd, args, { ...o, maxBytes: max + 1 });
  if (raw.length > max) throw new GitError('there are too many files to list', args, err);
  return raw.split('\0').filter(Boolean);
}

/** Words of git's or the system's, for a place that takes one line. */
const oneLine = (text: string) => text.replace(/[\r\n\u2028\u2029]+/g, ' ');

export interface ProjectRef { id: string; key: string; repo_url: string | null; main_branch: string }

export class RunnerHome {
  root: string;
  constructor(root: string) { this.root = root; }
  repoDir(p: { key: string }) { return join(this.root, 'repos', safeName(p.key)); }
  worktreeDir(p: { key: string }, taskId: string, n: number) { return join(this.root, 'worktrees', safeName(p.key), `${safeName(taskId)}-a${n}`); }
  spoolDir() { return join(this.root, 'spool'); }
}

export const branchFor = (taskId: string, n: number) => `loop/${taskId}-a${n}`;

/** Removes whatever is in this place: a file, a link (never what it leads to), a pipe or a folder. */
export const removeInPlace = (path: string) => rmSync(path, { recursive: true, force: true });

/**
 * Removes the locks a killed git command can leave for one attempt: index.lock and HEAD.lock in the worktree's own git
 * folder, and the lock of the attempt's branch in the clone. No other lock is touched. Only for when nothing else uses the
 * worktree. A worktree git cannot read is left as it is: the next git command says why.
 */
export async function removeKilledLocks(dir: string, branch: string): Promise<void> {
  const found = await git(dir, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], { allowFail: true });
  if (found.code !== 0) return;
  const [own, clone] = found.out.split('\n').map((path) => realpathSync(path));
  removeInPlace(join(own, 'index.lock'));
  removeInPlace(join(own, 'HEAD.lock'));
  const lock = join(clone, 'refs', 'heads', `${branch}.lock`);
  // An engineer may write the clone's refs. A folder on the way that was made a link would lead to another lock.
  if (existsSync(dirname(lock)) && realpathSync(dirname(lock)) === dirname(lock)) removeInPlace(lock);
}

/**
 * Gives the owner read, write and enter rights on `folder` and on every real folder inside it, so that what is in them can
 * be removed: some package tools make folders read-only. Follows no link and changes no file. What cannot be changed is
 * passed over: the removal that comes next says why it did not work.
 */
export function openFolders(folder: string): void {
  try {
    const found = lstatSync(folder);
    if (!found.isDirectory()) return;
    if ((found.mode & 0o700) !== 0o700) chmodSync(folder, (found.mode & 0o7777) | 0o700);
    for (const entry of readdirSync(folder, { withFileTypes: true })) if (entry.isDirectory()) openFolders(join(folder, entry.name));
  } catch { /* see above */ }
}

/**
 * `git clean` with `flags` in the worktree at `dir`. git cannot empty a read-only folder, so only when it failed the
 * folders are opened (openFolders) and it cleans once more. A second failure is thrown.
 */
export async function cleanWorktree(dir: string, flags: string): Promise<void> {
  const clean = () => git(dir, ['clean', flags]);
  await clean().catch(() => { openFolders(dir); return clean(); });
}

/** Removes a file, link or folder; only when that failed, its folders are opened (openFolders) and it is tried once more. */
export function removeOpening(path: string): void {
  try { removeInPlace(path); } catch { openFolders(path); removeInPlace(path); }
}

/**
 * Removes a folder made for one run; read-only folders in it are opened (removeOpening). Never throws: the job already has
 * its answer, or its own error, so a folder that will not go is named in one line of the log and left.
 */
export function removeThrowaway(path: string, log: (text: string) => void): void {
  try { removeOpening(path); } catch (e) {
    log(`a temporary folder of this run could not be removed and stays at ${path}: ${(e as Error).message.replace(/[\r\n\u2028\u2029]+/g, ' ')}\n`);
  }
}

/** Has git remove the checkout at `dir`, or removes it itself; a second try opens its folders first. A second failure is thrown. */
async function removeCheckoutFolder(repo: string, dir: string): Promise<void> {
  const remove = async () => {
    const r = await git(repo, ['worktree', 'remove', '--force', dir], { allowFail: true });
    if (r.code !== 0) rmSync(dir, { recursive: true, force: true });
  };
  // A read-only folder with files in it stops both ways of removing.
  await remove().catch(() => { openFolders(dir); return remove(); });
}

/**
 * Removes a throwaway checkout of a clone. Never throws: the job already has its answer, or its own error, so a folder
 * that will not go is named in one line of the log and left. The caller holds the repository's turn.
 */
export async function removeCheckout(repo: string, dir: string, log: (text: string) => void): Promise<void> {
  try {
    await removeCheckoutFolder(repo, dir);
    await git(repo, ['worktree', 'prune'], { allowFail: true });
  } catch (e) {
    log(`the temporary copy of the project could not be removed and stays at ${dir}: ${oneLine((e as Error).message)}\n`);
  }
}

/** The marker a merge sets in the clone while it works on an attempt (see mergeAttempt); it must not outlive the attempt. */
export const mergeMarkRef = (taskId: string, n: number) => `refs/merging/${branchFor(taskId, n)}`;

/** A commit a merge was about to push, and the commit of the main line it was put on. */
export interface Pushed { sha: string; onto: string }

// A merge notes each commit in the clone before it pushes it, so that the job which starts it again after the runner was
// lost knows its own commit: refs/pushed/<branch>/<built>/<commit>/<onto>. The built commit is part of the name, so that
// a note which could not be removed never counts for another build under the same branch name.
const pushedRefs = (taskId: string, n: number) => `refs/pushed/${branchFor(taskId, n)}/`;
const refsUnder = async (repo: string, prefix: string) => (await git(repo, ['for-each-ref', '--format=%(refname)', prefix])).out.split('\n').filter(Boolean);

/** Notes that `made`, which holds the change built as `built`, is about to be pushed. The caller holds the repository's turn. */
export async function notePushed(repo: string, taskId: string, n: number, built: string, made: Pushed): Promise<void> {
  await git(repo, ['update-ref', `${pushedRefs(taskId, n)}${built}/${made.sha}/${made.onto}`, made.sha]);
}

/** The commits noted for this build. A note does not say that the push arrived. */
export async function pushedCommits(repo: string, taskId: string, n: number, built: string): Promise<Pushed[]> {
  return (await refsUnder(repo, `${pushedRefs(taskId, n)}${built}/`)).map((ref) => {
    const [sha, onto] = ref.split('/').slice(-2);
    return { sha, onto };
  });
}

/** Removes the attempt's notes: every one is tried, then the first failure is thrown. The caller holds the repository's turn. */
export async function forgetPushed(repo: string, taskId: string, n: number): Promise<void> {
  let failed: Error | undefined;
  for (const ref of await refsUnder(repo, pushedRefs(taskId, n))) {
    await git(repo, ['update-ref', '-d', ref]).catch((e: Error) => { failed ??= e; });
  }
  if (failed) throw failed;
}

const hasClone = (dir: string) => existsSync(join(dir, '.git')) || existsSync(join(dir, 'HEAD'));

/**
 * The clone of the project, made on first use and brought up to date. Serialised per repository. When the project's
 * address has changed since the clone was made, `origin` is pointed at the new one before the fetch, so that nothing is
 * fetched from or pushed to the old repository. Only the clone's own config is written, never the user's git config.
 */
export function ensureClone(home: RunnerHome, p: ProjectRef): Promise<string> {
  const dir = home.repoDir(p);
  return serial(dir, async () => {
    if (!hasClone(dir)) {
      if (!p.repo_url) throw new Error('This project has no repository address yet, so there is nothing to clone.');
      mkdirSync(join(dir, '..'), { recursive: true });
      await git(undefined, ['clone', '--no-checkout', '--', p.repo_url, dir]);
    } else if (p.repo_url) {
      await followAddress(dir, p.repo_url);
    }
    await git(dir, ['fetch', '--prune', 'origin', `+refs/heads/${p.main_branch}:refs/remotes/origin/${p.main_branch}`])
      .catch(async (e: GitError) => { throw await namingDamage(dir, e); });
    return dir;
  });
}

async function followAddress(dir: string, url: string) {
  // `git clone` records a local folder by its full path; a relative one would otherwise be read from inside the clone.
  const address = existsSync(url) ? resolve(url) : url;
  // `config`, not `remote get-url`: the address as it was recorded, before any rewriting rule in the user's git config.
  const now = await git(dir, ['config', '--local', '--get', 'remote.origin.url'], { allowFail: true });
  if (now.out !== address) await git(dir, ['remote', 'set-url', 'origin', '--', address]);
}

/** How long the server the code is kept on has to answer, when it is asked whether it can be reached at all. */
export const LOOK_TIMEOUT_MS = 30_000;

/**
 * Asked after the clone could not be brought up to date: does the server the code is kept on fail to answer one more short
 * question too, or refuse this computer? False when it answers: the fault is then on this computer (a damaged clone, a
 * full disk). Also false after a stop, which is not asked about, and when there is nobody to ask. What git prints here may
 * quote the address, so it is neither logged nor returned.
 */
export async function codeServerSilent(home: RunnerHome, p: ProjectRef, signal?: AbortSignal): Promise<boolean> {
  const url = p.repo_url;
  const clone = home.repoDir(p);
  // Without an address only the clone knows one, and without a clone there is nobody to ask.
  if (signal?.aborted || (!url && !existsSync(clone))) return false;
  const look = await git(url ? undefined : clone, ['ls-remote', '--heads', '--', url || 'origin'], { allowFail: true, timeoutMs: LOOK_TIMEOUT_MS });
  return look.code !== 0 && !signal?.aborted;
}

export interface Worktree { dir: string; branch: string; baseSha: string }

/** A fresh worktree for attempt `n` of a task, on a new branch from the tip of the main line. A leftover of the same name is replaced. */
export function createWorktree(home: RunnerHome, p: ProjectRef, taskId: string, n: number): Promise<Worktree> {
  return ensureClone(home, p).then((repo) => serial(repo, async () => {
    const dir = home.worktreeDir(p, taskId, n), branch = branchFor(taskId, n);
    await removeWorktree(repo, dir, branch);
    const baseSha = (await git(repo, ['rev-parse', `refs/remotes/origin/${p.main_branch}`])).out;
    mkdirSync(join(dir, '..'), { recursive: true });
    await git(repo, ['worktree', 'add', '-b', branch, dir, baseSha]);
    return { dir, branch, baseSha };
  }));
}

/**
 * The folders whose records are locked with exactly the reason git gives while it makes a checkout, by their real paths
 * (git records them so). The lock stays on when git was stopped before it was done.
 */
async function lockedInitializing(repo: string): Promise<string[]> {
  const found: string[] = [];
  let path = '';
  for (const line of await gitList(repo, ['worktree', 'list', '--porcelain', '-z'])) {
    if (line.startsWith('worktree ')) path = line.slice('worktree '.length);
    else if (line === 'locked initializing') found.push(path);
  }
  return found;
}

/**
 * When git was stopped while it made the checkout at `dir`, removes what there is of the folder and takes the lock off,
 * so that it can be made again. git writes `.git` first and the files after it, so such a folder can look whole. Nothing
 * is lost: the caller holds the repository's turn, so nobody else is making this folder now, and an engineer only starts
 * after git has taken the lock off, so no work can be in it. The branch is not touched. The lock comes off last: a runner
 * stopped during the removal leaves it on, and the next call starts over.
 */
async function removeHalfMade(repo: string, dir: string): Promise<void> {
  const recorded = join(realpathSync(dirname(dir)), basename(dir));
  if (!(await lockedInitializing(repo)).includes(recorded)) return;
  const records = join(repo, '.git', 'worktrees');
  openFolders(records);
  if (existsSync(dir)) await removeCheckoutFolder(repo, dir);
  await git(repo, ['worktree', 'unlock', '--', recorded]);
  openFolders(records);
}

/**
 * The attempt's worktree, made again from its branch when it is gone (a runner that restarted) or when making it was cut
 * off (removeHalfMade). The branch is made new, at `headSha`, only when it really is not there. When it is there and
 * cannot be read, this throws refCommit's GitError before anything is written.
 */
export function ensureWorktree(home: RunnerHome, p: ProjectRef, taskId: string, n: number, headSha: string): Promise<Worktree> {
  const repo = home.repoDir(p), branch = branchFor(taskId, n);
  const tip = () => refCommit(repo, `refs/heads/${branch}`);
  // Asked before the clone is brought up to date, too: a damaged ref makes git's fetch fail, in words that blame the
  // repository the project comes from. A clone that is not there yet has no branch to ask about.
  const asked = existsSync(join(repo, '.git')) ? serial(repo, tip) : Promise.resolve(null);
  return asked.then(() => ensureClone(home, p)).then(() => serial(repo, async () => {
    const dir = home.worktreeDir(p, taskId, n);
    const baseSha = (await git(repo, ['rev-parse', `refs/remotes/origin/${p.main_branch}`])).out;
    mkdirSync(join(dir, '..'), { recursive: true });
    await removeHalfMade(repo, dir);
    if (existsSync(join(dir, '.git'))) return { dir, branch, baseSha };
    const there = await tip();
    await git(repo, ['worktree', 'prune']);
    if (there === null) await git(repo, ['branch', branch, headSha]);
    await git(repo, ['worktree', 'add', dir, branch]);
    return { dir, branch, baseSha };
  }));
}

async function removeWorktree(repo: string, dir: string, branch: string) {
  // git's own folders for the worktrees, which an engineer may write: what stays there would keep the branch.
  const records = join(repo, '.git', 'worktrees');
  openFolders(records);
  // A locked record is not pruned, and a runner killed during `worktree add` leaves one. Fails when there is no lock.
  await git(repo, ['worktree', 'unlock', '--', dir], { allowFail: true });
  if (existsSync(dir)) await removeCheckoutFolder(repo, dir);
  openFolders(records);
  await git(repo, ['worktree', 'prune']);
  await git(repo, ['branch', '-D', branch], { allowFail: true });
}

/** The attempts whose worktrees are on disk, by the folder's names. */
export function keptAttempts(home: RunnerHome): { project: string; task_id: string; n: number }[] {
  const root = join(home.root, 'worktrees');
  const names = (dir: string) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : []);
  return names(root).flatMap((project) => names(join(root, project)).flatMap((name) => {
    const found = /^(.+)-a(\d+)$/.exec(name);
    return found ? [{ project, task_id: found[1], n: Number(found[2]) }] : [];
  }));
}

/** For git commands on files an engineer may have written: no hook and no file watcher of any config is started, and no submodule is updated. */
const QUIET = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false'];

/**
 * Is this new file one to leave out of unfinished work? A repository inside the folder, anything that is no ordinary file
 * or link, and the empty read-only files a killed sandbox leaves where it kept something from a run.
 */
function leftOut(dir: string, path: string): boolean {
  if (path.endsWith('/')) return true;
  try {
    const found = lstatSync(join(dir, path));
    return !(found.isSymbolicLink() || (found.isFile() && (found.size > 0 || (found.mode & 0o200) !== 0)));
  } catch { return true; }
}

/**
 * The submodule folders among the entries of an index (`ls-files -s`). `git add` runs git inside each of them, and that git
 * obeys the config found there, which can name a program. So this throws when a name cannot be handed back to git as it is
 * (not valid text).
 */
function submodulesIn(entries: string[]): string[] {
  const paths = entries.filter((entry) => entry.startsWith('160000 ')).map((entry) => entry.slice(entry.indexOf('\t') + 1));
  if (paths.some((path) => path.includes('\uFFFD'))) throw new Error('the name of a submodule folder is not valid text');
  return paths;
}

/** Is something other than a folder in this place? Where that cannot be looked up, the answer is yes. */
function fileThere(path: string): boolean {
  try { return !lstatSync(path).isDirectory(); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

/** git's own folder of the clone at `repo`. */
function cloneDir(repo: string): string {
  const inside = join(repo, '.git');
  return existsSync(inside) ? inside : repo;
}

/**
 * Which commit does `ref` name in the clone at `repo`? The commit, or null when the ref really is not there. git ends
 * with 1 for a ref that is not there, and also for one whose file is empty or garbled (as a disk fault leaves it), so
 * then the ref's file is looked for. git's warning does not decide, because git translates its texts. Throws a GitError
 * when the ref is there and cannot be read, and when git gives no answer at all.
 */
async function refCommit(repo: string, ref: string): Promise<string | null> {
  // The clone is named: when git cannot read it, it must not answer from a repository around the runner's folder.
  const clone = cloneDir(repo);
  const ask = [`--git-dir=${clone}`, 'rev-parse', '--verify', '--quiet', ref];
  const found = await git(repo, ask, { allowFail: true });
  if (found.code === 0 && found.out) return found.out;
  const there = found.code === 1 && fileThere(join(clone, ref));
  if (found.code === 1 && !there) return null;
  const said = oneLine(found.err.trim());
  const why = there ? `${ref} is there but cannot be read${said && ` (${said})`}` : said || (found.code === null ? 'it did not start or was stopped' : `exit ${found.code}`);
  throw new (there ? UnreadableRef : GitError)(`git rev-parse failed: ${why}`, ask, found.err);
}

/** Is this file in order as a symbolic ref? git cannot read one whose target is damaged, though the file itself is fine. */
function symbolicRef(file: string): boolean {
  try { return /^ref: refs\/[^\s\0]+\n?$/.test(readFileSync(file, 'utf8')); } catch { return false; }
}

/**
 * The refs of the clone at `repo` that have a file of their own which git cannot read, sorted. Looks at files only, and
 * changes none. Passed over, because they are not what is damaged or git does not read them: symbolic refs, lock files,
 * names that start with a dot, links, and a folder that cannot be listed.
 */
async function unreadableRefs(repo: string): Promise<string[]> {
  const clone = cloneDir(repo);
  const found: string[] = [];
  const look = async (folder: string): Promise<void> => {
    let entries;
    try { entries = readdirSync(join(clone, folder), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const ref = `${folder}/${entry.name}`;
      if (entry.name.startsWith('.') || entry.name.endsWith('.lock')) continue;
      if (entry.isDirectory()) await look(ref);
      else if (entry.isFile()) {
        try { await refCommit(repo, ref); } catch (e) {
          if (e instanceof UnreadableRef && !symbolicRef(join(clone, ref))) found.push(ref);
        }
      }
    }
  };
  await look('refs');
  return found.sort();
}

/**
 * The error of a fetch that failed. One damaged ref makes every fetch in a clone fail, in git's words as if the
 * repository could not be reached: then the error names that ref first. Otherwise, also when the refs cannot be looked
 * through, it is the fetch's own error as it was.
 */
async function namingDamage(repo: string, failed: GitError): Promise<GitError> {
  const [first, ...more] = await unreadableRefs(repo).catch(() => []);
  if (!first) return failed;
  const others = more.length ? ` (and ${more.length} more)` : '';
  const said = oneLine(failed.message.replace(/^git fetch failed: /, ''));
  return new GitError(`git fetch failed: ${shownPath(first)} is there but cannot be read${others}: ${said}`, failed.args, failed.stderr);
}

/**
 * Commits what an attempt's worktree holds that no commit does, as 'Unfinished work on <task>', and leaves the attempt's
 * branch on it. Files that .gitignore names stay out, and so does what changed in a submodule. No hook runs and nothing is
 * signed. Only for when nothing else uses the worktree. Throws, before anything is added, when a list of its files has
 * `listBytes` characters or more, and, before the branch is written, when git cannot read the branch (refCommit).
 */
export async function commitUnfinished(dir: string, branch: string, taskId: string, listBytes = MANY_BYTES): Promise<void> {
  if (!existsSync(join(dir, '.git'))) return;
  await removeKilledLocks(dir, branch);
  const run = (args: string[], o: { allowFail?: boolean } = {}) => git(dir, [...QUIET, ...args], { ...o, maxBytes: MANY_BYTES });
  const head = (await run(['rev-parse', 'HEAD'])).out;
  // The engineer may write the index, and a mark in it could hide a changed file.
  await run(['read-tree', 'HEAD']);
  // A list of `listBytes` characters is refused already, and before anything is added: what would be missing from a cut
  // list could be the very entry that has to be left out.
  const listed = (args: string[]) => gitList(dir, [...QUIET, 'ls-files', '-z', ...args], { maxBytes: listBytes - 1 });
  const submodules = submodulesIn(await listed(['-s']));
  const added = await listed(['--others', '--exclude-standard']);
  await run(['add', '-A', '--', '.', ...[...submodules, ...added.filter((path) => leftOut(dir, path))].map((path) => `:(exclude,literal)${path}`)]);
  const tree = (await run(['write-tree'])).out;
  const ref = `refs/heads/${branch}`;
  // A damaged branch file must not pass for no branch: writing over it would lose the commits it named.
  const tip = (await refCommit((await run(['rev-parse', '--path-format=absolute', '--git-common-dir'])).out, ref)) ?? '';
  // An engineer that left the branch: its commits stay reachable as a second parent.
  const aside = tip !== '' && (await run(['merge-base', '--is-ancestor', tip, head], { allowFail: true })).code !== 0;
  let commit = head;
  if (aside || tree !== (await run(['rev-parse', `${head}^{tree}`])).out) {
    commit = (await run(['commit-tree', tree, '-p', head, ...(aside ? ['-p', tip] : []), '-m', `Unfinished work on ${taskId}`])).out;
  }
  if (commit !== tip) await run(['update-ref', '--no-deref', ref, commit]);
}

const unfinishedRef = (taskId: string, n: number) => `refs/unfinished/${taskId}/a${n}`;

/** Outside the worktree and the clone, which an engineer may write. */
const buildMark = (home: RunnerHome, p: { key: string }, taskId: string, n: number) => join(home.root, 'building', safeName(p.key), `${safeName(taskId)}-a${n}`);

/**
 * Marks that the engineer of an attempt is at work. Only then is what is not committed the attempt's own work: after the
 * build, tests and merges change the files too, and committing those could undo the finished change. Set right before the
 * engineer starts, and for a build that goes on only after resumeWork has returned: a runner that is killed while the
 * kept work is being written leaves no mark, so half of it is never committed as the whole.
 */
export function markBuilding(home: RunnerHome, p: { key: string }, taskId: string, n: number): void {
  const mark = buildMark(home, p, taskId, n);
  mkdirSync(dirname(mark), { recursive: true });
  writeFileSync(mark, '');
}

export const markBuilt = (home: RunnerHome, p: { key: string }, taskId: string, n: number) => rmSync(buildMark(home, p, taskId, n), { force: true });

/**
 * Has `task` a kept ref (refs/attempts/<task>/<time>) that is there and cannot be read? The GitError that says which, or
 * null. git leaves such a ref out of its lists, so the folder's files are looked at: only names that are all digits, as a
 * kept time is, so no lock file. One older than `maxAgeMs` does not count, because its work would be pruned anyway; its
 * file is left alone. A folder that cannot be listed counts as damaged.
 */
async function damagedKeptRef(repo: string, taskId: string, now: number, maxAgeMs: number): Promise<GitError | null> {
  const folder = `refs/attempts/${taskId}`;
  let names: string[];
  try { names = readdirSync(join(cloneDir(repo), folder)); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    return new GitError(`${folder} is there but cannot be read (${code})`, [], '');
  }
  for (const name of names) {
    if (!/^\d+$/.test(name) || now - Number(name) > maxAgeMs) continue;
    try { await refCommit(repo, `${folder}/${name}`); } catch (e) { return e as GitError; }
  }
  return null;
}

/**
 * The work that attempt `n` of a task left to go on from on this machine, when it is not older than it is kept for: what
 * it kept itself or, when it was lost before its engineer started, what it was to go on from (passOnKept). Null when there
 * is none here. Throws a GitError when git cannot read whether there is: also when no kept ref that can be read points at
 * that work and one of the task's kept refs is damaged.
 */
async function keptWork(repo: string, taskId: string, n: number, now: number): Promise<string | null> {
  const marked = await refCommit(repo, unfinishedRef(taskId, n));
  if (!marked) return null;
  const refs = (await git(repo, ['for-each-ref', '--points-at', marked, '--format=%(refname)', `refs/attempts/${taskId}/`])).out.split('\n').filter(Boolean);
  if (!refs.length) {
    const damaged = await damagedKeptRef(repo, taskId, now, KEEP_ATTEMPTS_MS);
    if (damaged) throw damaged;
  }
  return refs.some((ref) => now - Number(ref.split('/').pop()) <= KEEP_ATTEMPTS_MS) ? marked : null;
}

/**
 * For an attempt `n` that is to go on, before anything else it does: the work of the attempt before it gets attempt n's name
 * too. An attempt that fails or is lost before the work is in its files (no connection to the repository, a failed install)
 * so leaves it for the next one. The name holds only until resumeWork has returned (dropPassedOn). With no clone yet there
 * is nothing to pass on. Does not throw: the build goes on, and the log says what did not work.
 */
export function passOnKept(home: RunnerHome, p: ProjectRef, taskId: string, n: number, now: number, log: (text: string) => void): Promise<void> {
  const repo = home.repoDir(p);
  return serial(repo, async () => {
    if (!hasClone(repo)) return;
    try {
      const kept = await keptWork(repo, taskId, n - 1, now);
      if (kept) await git(repo, ['update-ref', '--no-deref', unfinishedRef(taskId, n), kept]);
    } catch (e) {
      log(`the unfinished work of the last attempt could not be noted for the next one (${oneLine((e as Error).message)})\n`);
    }
  });
}

/**
 * Takes away the name passOnKept gave attempt `n`. From here on only what the attempt itself leaves counts: work that its
 * engineer threw away, or that it could not put into its files, must not come back. When the name cannot be removed (a
 * killed git can leave packed-refs.lock in the clone), `startSha`, the commit the attempt started from, is written into it:
 * that is no kept work, so the name passes nothing on, and writing it does not need that lock. No lock is touched, as
 * another attempt's git may hold it. pruneAttemptRefs removes the name later. Throws only when the writing fails too.
 */
export function dropPassedOn(home: RunnerHome, p: ProjectRef, taskId: string, n: number, startSha: string, log: (text: string) => void): Promise<void> {
  const repo = home.repoDir(p), ref = unfinishedRef(taskId, n);
  return serial(repo, async () => {
    try { await git(repo, ['update-ref', '--no-deref', '-d', ref]); } catch (e) {
      await git(repo, ['update-ref', '--no-deref', ref, startSha]).catch(() => { throw e; });
      log(`the name of the unfinished work of the last attempt could not be removed, so it now names where this attempt started and passes nothing on (${oneLine((e as Error).message)})\n`);
    }
  });
}

/** Is there anything at this path? A path that leads through a file has nothing. */
function somethingAt(path: string): boolean {
  try { lstatSync(path); return true; } catch { return false; }
}

/**
 * The file or link that writing `path` in the worktree at `dir` would replace: the one at `path`, or one that stands where
 * a folder on the way to it has to be. Null when there is none. Looks through no link. Throws when it cannot look.
 */
function inTheWay(dir: string, path: string): string | null {
  const parts = path.split('/');
  for (let i = 1; i <= parts.length; i++) {
    const at = parts.slice(0, i).join('/');
    const found = lstatSync(join(dir, at), { throwIfNoEntry: false });
    if (!found) return null;
    if (!found.isDirectory()) return found.isFile() || found.isSymbolicLink() ? at : null;
  }
  return null;
}

/** A file or link of the worktree as it was: where a file's copy is, or where a link leads. */
type Saved = { path: string; mode: number; copy: string } | { path: string; link: Buffer };

/** Copies the files and links at `paths` of the worktree at `dir`, the files into `folder`. Throws when one cannot be. */
function saveFiles(dir: string, paths: string[], folder: string): Saved[] {
  return paths.map((path, i) => {
    const from = join(dir, path), found = lstatSync(from);
    if (found.isSymbolicLink()) return { path, link: readlinkSync(from, { encoding: 'buffer' }) };
    const copy = join(folder, String(i));
    copyFileSync(from, copy);
    return { path, mode: found.mode & 0o7777, copy };
  });
}

/** Puts what saveFiles copied back in its places, with its rights. Writes through no link: throws where one is on the way. */
function putBackFiles(dir: string, saved: Saved[]): void {
  for (const file of saved) {
    let folder = dir;
    for (const part of file.path.split('/').slice(0, -1)) {
      folder = join(folder, part);
      const found = lstatSync(folder, { throwIfNoEntry: false });
      if (!found) mkdirSync(folder);
      else if (!found.isDirectory()) throw new Error(`${shownPath(file.path)} has no folder to go back into`);
    }
    const to = join(dir, file.path);
    removeOpening(to);
    if ('link' in file) symlinkSync(file.link, to);
    else { copyFileSync(file.copy, to); chmodSync(to, file.mode); }
  }
}

/**
 * Puts the worktree at `dir` back to HEAD after writing into it failed: changed and removed files come back, and the new
 * ones go. `added` are the files the write could create where there was nothing; they are removed by name, as the main
 * line's .gitignore may hide them from git clean. Other ignored files stay, such as installed packages; those the write
 * could have replaced are for the caller to put back (putBackFiles). Only for when nothing else uses the worktree. Throws
 * when git cannot do it.
 */
async function backToHead(dir: string, branch: string, added: string[]): Promise<void> {
  // A git command that was stopped leaves its lock.
  await removeKilledLocks(dir, branch);
  openFolders(dir);
  for (const path of added) {
    if (somethingAt(join(dir, path))) removeInPlace(join(dir, path));
  }
  await git(dir, [...QUIET, 'reset', '--hard', '--quiet', 'HEAD']);
  // The folders made for the new files, which are empty now.
  await git(dir, [...QUIET, 'clean', '-fdq']);
}

/** How many names one git command is given at most, so that they fit on its command line. */
const NAMES_PER_CALL = 200;

/**
 * Removes the files of `deleted`, which the kept work does not have, that are still in the worktree at `dir`: git only
 * warns when it cannot remove one, and the next commit would bring it back. Only what git lists as untracked, ignored or
 * not, is removed: that list looks through no link, so nothing that a link now leads to is reached. Throws when a file
 * cannot be removed, or git cannot list them.
 */
async function removeDeleted(dir: string, deleted: string[]): Promise<void> {
  // A quick look first, which does follow links on the way: what it finds is only a question for git.
  const there = deleted.filter((path) => somethingAt(join(dir, path)));
  const left: string[] = [];
  for (let i = 0; i < there.length; i += NAMES_PER_CALL) {
    const asked = there.slice(i, i + NAMES_PER_CALL);
    const listed = await gitList(dir, [...QUIET, 'ls-files', '-z', '--others', '--', ...asked.map((path) => `:(literal)${path}`)]);
    // A name can be a folder now, and git then lists what is in it.
    const names = new Set(asked);
    left.push(...listed.filter((path) => names.has(path)));
  }
  if (!left.length) return;
  openFolders(dir);
  for (const path of left) removeInPlace(join(dir, path));
}

/**
 * Puts the work that the attempt before `n` left to go on from (keptWork) on top of the main line in the new worktree of
 * attempt `n`, as changes that are not committed. Returns whether it did; when not, the files are those of the main line,
 * with what was installed beside them, and the log says why, also when git could not read whether there is such work. It
 * does not throw for that: the build goes on. The writing has failed when git says so, and also when a file the kept work
 * deletes is still there and cannot be removed (removeDeleted). Then the files are put back first (backToHead), and the
 * installed files and links that stood where the kept work adds one are put back from copies made before the write
 * (saveFiles). When a copy cannot be made, nothing is written. It throws only when putting back fails: the files are then
 * mixed, and no engineer may start on them. When it returns false, `startedClean` is told which kind of reason it was.
 */
export function resumeWork(home: RunnerHome, p: ProjectRef, taskId: string, n: number, now: number, log: (text: string) => void, startedClean?: (cause: CleanStart) => void): Promise<boolean> {
  const repo = home.repoDir(p), dir = home.worktreeDir(p, taskId, n);
  const clean = (why: string, cause: CleanStart = 'failed') => { log(`${why}, so this attempt starts clean\n`); startedClean?.(cause); return false; };
  return serial(repo, async () => {
    let kept: string | null;
    try { kept = await keptWork(repo, taskId, n - 1, now); } catch (e) {
      return clean(`git could not read whether the last attempt left unfinished work (${oneLine((e as Error).message)})`);
    }
    if (!kept) return clean('no unfinished work of the last attempt is kept on this machine', 'nothing_kept');
    // merge-tree works out the result without touching any file, so a conflict leaves nothing behind.
    const merged = await git(dir, [...QUIET, 'merge-tree', '--write-tree', '--no-messages', 'HEAD', kept], { allowFail: true, maxBytes: MANY_BYTES });
    if (merged.code === 1) return clean('the unfinished work of the last attempt conflicts with the main line', 'conflict');
    if (merged.code !== 0) return clean(`the unfinished work of the last attempt could not be put on the main line (${merged.err.trim()})`);
    const tree = merged.out.split('\n')[0];
    if (tree === (await git(dir, ['rev-parse', 'HEAD^{tree}'])).out) return clean('the last attempt left nothing that the main line does not have', 'already_there');
    const named = (filter: 'A' | 'D') => gitList(dir, [...QUIET, 'diff-tree', '-r', '-z', '--name-only', '--no-renames', `--diff-filter=${filter}`, 'HEAD', tree]);
    const adds = await named('A'), deleted = await named('D');
    // Asked before the write: what is there already, such as an installed file, is not removed when the write fails.
    const added = adds.filter((path) => !somethingAt(join(dir, path)));
    // Beside the worktrees: no engineer of this attempt writes there, and a runner that is killed leaves a name that
    // removeLeftoverCheckouts clears away.
    let copies: string | undefined;
    try {
      let saved: Saved[];
      try {
        // A file of the main line that the kept work makes a folder of is not one to copy: backToHead brings it back.
        const tracked = new Set(deleted);
        const standing = [...new Set(adds.map((path) => inTheWay(dir, path)).filter((path): path is string => path !== null && !tracked.has(path)))];
        if (standing.length) copies = mkdtempSync(join(dirname(dir), '.saved.'));
        saved = copies ? saveFiles(dir, standing, copies) : [];
      } catch (e) {
        return clean(`an installed file that the unfinished work of the last attempt would replace could not be copied (${oneLine((e as Error).message)})`);
      }
      const put = await git(dir, [...QUIET, 'read-tree', '-m', '-u', 'HEAD', tree], { allowFail: true });
      let why = put.code === 0 ? null : put.err.trim();
      if (why === null) {
        try { await removeDeleted(dir, deleted); } catch (e) { why = `a file it deletes could not be removed: ${(e as Error).message}`; }
      }
      if (why !== null) {
        const failed = `the unfinished work of the last attempt could not be written into the files (${oneLine(why)})`;
        try {
          await backToHead(dir, branchFor(taskId, n), added);
          putBackFiles(dir, saved);
        } catch (e) {
          throw new Error(`${failed}, and the files could not be put back: ${oneLine((e as Error).message)}`);
        }
        return clean(failed);
      }
      log(`going on from the unfinished work of the last attempt (${kept.slice(0, 12)}), on top of the main line\n`);
      return true;
    } finally {
      if (copies) removeThrowaway(copies, log);
    }
  });
}

/**
 * An attempt is over without a merge: its commits are kept under refs/attempts/<task>/<time> (when it made any), then
 * its merge marker, notes of pushed commits, worktree and branch are removed. A note that cannot be removed is only
 * logged. With `unfinished` (its log), an attempt that was still being built has what is not committed committed first,
 * so that it is kept too; when that does not work, the log says so and the rest goes on. Work is removed only once git
 * has said whether there is something to keep: when it cannot answer (a clone or a branch file it cannot read), this
 * throws a GitError and the worktree, the branch and the merge marker all stay.
 * The attempt's name under refs/unfinished gets the commit only when that holds something the main line does not have:
 * an attempt with no work of its own, also one the main line has moved past, leaves a passed-on name (passOnKept) as it is.
 */
export function discardAttempt(home: RunnerHome, p: ProjectRef, taskId: string, n: number, now: number, unfinished?: (text: string) => void): Promise<string | null> {
  const repo = home.repoDir(p);
  return serial(repo, async () => {
    if (!existsSync(repo)) return null;
    const dir = home.worktreeDir(p, taskId, n), branch = branchFor(taskId, n);
    let kept: string | null = null;
    if (unfinished && existsSync(buildMark(home, p, taskId, n))) {
      try { await commitUnfinished(dir, branch, taskId); } catch (e) { unfinished(`the uncommitted work could not be kept: ${(e as Error).message}\n`); }
    }
    const head = await refCommit(repo, `refs/heads/${branch}`);
    if (head) {
      const base = await git(repo, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${p.main_branch}`], { allowFail: true });
      if (base.out !== head) {
        let at = now;
        while ((await git(repo, ['rev-parse', '--verify', '--quiet', `refs/attempts/${taskId}/${at}`], { allowFail: true })).code === 0) at++;
        kept = `refs/attempts/${taskId}/${at}`;
        await git(repo, ['update-ref', kept, head]);
        const inMain = await git(repo, ['merge-base', '--is-ancestor', head, `refs/remotes/origin/${p.main_branch}`], { allowFail: true });
        if (inMain.code !== 0) await git(repo, ['update-ref', '--no-deref', unfinishedRef(taskId, n), head]);
      }
    }
    // A marker that outlives its attempt would let a later, different commit of the same name skip the changed-files check.
    await git(repo, ['update-ref', '-d', mergeMarkRef(taskId, n)], { allowFail: true });
    await forgetPushed(repo, taskId, n).catch((e: Error) => {
      (unfinished ?? ((text: string) => printError(text.trim())))(`a note of a pushed commit could not be removed: ${oneLine(e.message)}\n`);
    });
    await removeWorktree(repo, dir, branch);
    markBuilt(home, p, taskId, n);
    return kept;
  });
}

/** After a merge: the branch and worktree are not needed any more (the commits are on the main line). */
export function removeAttempt(home: RunnerHome, p: ProjectRef, taskId: string, n: number): Promise<void> {
  const repo = home.repoDir(p);
  return serial(repo, () => dropAttemptFiles(home, p, taskId, n));
}

/** removeAttempt without taking the repository's turn: for a caller that already holds it. */
export function dropAttemptFiles(home: RunnerHome, p: ProjectRef, taskId: string, n: number): Promise<void> {
  return removeWorktree(home.repoDir(p), home.worktreeDir(p, taskId, n), branchFor(taskId, n));
}

/**
 * Deletes the kept attempts older than 14 days (`maxAgeMs`). Returns the refs that were deleted. A name under
 * refs/unfinished whose work is not kept any more goes too. It stays when a kept ref of its task is damaged
 * (damagedKeptRef), because that may be the one that keeps the work, and the console says so once for that task.
 */
export function pruneAttemptRefs(repo: string, now: number, maxAgeMs: number = KEEP_ATTEMPTS_MS): Promise<string[]> {
  return serial(repo, async () => {
    if (!existsSync(repo)) return [];
    const refs = (await git(repo, ['for-each-ref', '--format=%(refname)', 'refs/attempts'])).out.split('\n').filter(Boolean);
    const gone: string[] = [];
    for (const ref of refs) {
      const at = Number(ref.split('/').pop());
      if (Number.isFinite(at) && now - at > maxAgeMs) { await git(repo, ['update-ref', '-d', ref]); gone.push(ref); }
    }
    const held = new Set<string>();
    for (const ref of (await git(repo, ['for-each-ref', '--format=%(refname)', 'refs/unfinished'])).out.split('\n').filter(Boolean)) {
      const task = ref.split('/')[2];
      if ((await git(repo, ['for-each-ref', '--points-at', ref, '--format=%(refname)', `refs/attempts/${task}/`])).out) continue;
      const damaged = await damagedKeptRef(repo, task, now, maxAgeMs);
      if (!damaged) await git(repo, ['update-ref', '-d', ref]);
      else if (!held.has(task)) {
        held.add(task);
        printError(`the name of the unfinished work of task ${task} stays: ${damaged.message}`);
      }
    }
    return gone;
  });
}

/** Prunes every clone under the runner's home. A clone that cannot be pruned is reported and passed over. */
export async function pruneAllAttemptRefs(home: RunnerHome, now: number): Promise<string[]> {
  const dir = join(home.root, 'repos');
  if (!existsSync(dir)) return [];
  const gone: string[] = [];
  for (const name of readdirSync(dir)) {
    try { gone.push(...await pruneAttemptRefs(join(dir, name), now)); } catch (e) {
      printError(`removing old kept attempts of project ${name}: ${(e as Error).message}`);
    }
  }
  return gone;
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** The throwaway checkouts: of a role that reads, of a batch of tests, and of a search for what broke the main line. */
const THROWAWAY = new RegExp(`^(?:(?:read|batch)-${UUID}|vibmngr-bisect-[A-Za-z0-9]{6})$`);

/**
 * Takes away the lock that a runner killed during `worktree add` left on a record: only one that says 'initializing', of a
 * folder below `own` (this runner's worktrees) that is gone. git can then forget the record. The caller holds the
 * repository's turn.
 */
async function unlockHalfMade(repo: string, own: string): Promise<void> {
  for (const path of await lockedInitializing(repo)) {
    if (path.startsWith(own + sep) && !existsSync(path)) await git(repo, ['worktree', 'unlock', '--', path]);
  }
}

/**
 * Removes what a killed runner left beside the attempts' worktrees: its throwaway checkouts and the settings files and
 * folders of its runs (their names start with a dot), then has git forget the checkouts that are gone, also one whose
 * making was cut off (unlockHalfMade). An attempt's folder and any other name stay. A link is removed itself, never what it
 * leads to. What fails is reported and the rest goes on. Only for when the runner starts and no job of this runner is running.
 */
export async function removeLeftoverCheckouts(home: RunnerHome): Promise<void> {
  const root = join(home.root, 'worktrees');
  const report = (what: string, e: unknown) => printError(`removing leftovers in ${what}: ${(e as Error).message}`);
  const entries = (dir: string) => {
    try { return readdirSync(dir, { withFileTypes: true }); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') report(dir, e);
      return [];
    }
  };
  for (const project of entries(root).filter((e) => e.isDirectory())) {
    const folder = join(root, project.name);
    for (const e of entries(folder)) {
      if (!e.name.startsWith('.') && !(THROWAWAY.test(e.name) && (e.isDirectory() || e.isSymbolicLink()))) continue;
      const path = join(folder, e.name);
      // A read-only folder with files in it stops the removal until it is opened.
      try { removeOpening(path); } catch (err) { report(path, err); }
    }
    const repo = join(home.root, 'repos', project.name);
    if (!existsSync(repo)) continue;
    try {
      await serial(repo, async () => {
        openFolders(join(repo, '.git', 'worktrees'));
        // git records a folder by its real path.
        await unlockHalfMade(repo, realpathSync(root));
        await git(repo, ['worktree', 'prune']);
      });
    } catch (e) { report(repo, e); }
  }
}

/**
 * The files a range of commits changed. A moved file is listed at its old path and its new one, so that moving it out of
 * a sensitive area still counts; names are given as they are, never trimmed or quoted, and a list too long to read whole throws (gitList).
 */
export async function changedFiles(dir: string, base: string, head: string): Promise<string[]> {
  return gitList(dir, ['diff', '--no-renames', '--name-only', '-z', base, head]);
}
