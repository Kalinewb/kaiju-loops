// Reads from git what the change rules judge (shared/guard.ts): the attempt's diff against its base, the versions in its
// manifests, and whether anything was left uncommitted. It decides nothing. Whatever git cannot answer is thrown, so an
// attempt that could not be read is never taken for a clean one.
import { execFile } from 'node:child_process';
import type { ChecksPayload } from '../shared/runner-api.ts';
import { matchesGlob } from '../shared/guard.ts';
import type { GuardChange, GuardInput } from '../shared/guard.ts';
import { GitError, gitEnv } from './git.ts';

/** The most one answer from git may hold. */
const MAX_BYTES = 64 * 1024 * 1024;
const TIMEOUT_MS = 5 * 60_000;

/** A diff that the settings and attributes of the repository, which the engineer may have changed, cannot alter or hide. */
const DIFF = ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=none', '--submodule=short'];

class TooLong extends GitError {}

/**
 * Runs git and returns every byte it printed. `git()` in git.ts trims the output and keeps only the end of a long one,
 * which here would hide changes; this fails instead.
 */
function read(dir: string, args: string[], signal?: AbortSignal): Promise<Buffer> {
  // Paths are names, not patterns; and the commits are read as they will be pushed, without local replacements.
  const env = { ...process.env, ...gitEnv({ GIT_LITERAL_PATHSPECS: '1', GIT_NO_REPLACE_OBJECTS: '1' }) };
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd: dir, env, encoding: 'buffer', maxBuffer: MAX_BYTES, timeout: TIMEOUT_MS, killSignal: 'SIGKILL', signal }, (error, stdout, stderr) => {
      if (!error) { resolve(stdout); return; }
      const said = stderr.toString('utf8').trim();
      const Kind = (error as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? TooLong : GitError;
      reject(new Kind(`git ${args[0]} failed: ${said || error.message}`, args, said));
    });
  });
}
const readText = async (dir: string, args: string[], signal?: AbortSignal) => (await read(dir, args, signal)).toString('utf8');

type PathList = 'ownerOnlyGlobs' | 'protectedGlobs' | 'testGlobs' | 'appendOnlyGlobs' | 'allowPaths' | 'ownerAllowPaths';

/**
 * One path list of the job. A job written before the lists existed has none, and a stored value can be something else:
 * either way it is thrown, because an empty list in its place would let everything through.
 */
function paths(p: ChecksPayload, name: PathList): string[] {
  const list: unknown = p[name];
  if (Array.isArray(list) && list.every((glob) => typeof glob === 'string')) return list;
  throw new Error(`the job does not say which paths are protected: ${name} is not a list of text`);
}

/** Everything checkGuard needs to judge the commit `head`, which is checked out in `dir`. */
export async function readGuardInput(dir: string, head: string, p: ChecksPayload, signal?: AbortSignal): Promise<GuardInput> {
  const task = { allowPaths: paths(p, 'allowPaths'), ownerAllowPaths: paths(p, 'ownerAllowPaths'), allowTestEdits: p.task.allow_test_edits };
  const config = { protectedGlobs: paths(p, 'protectedGlobs'), ownerOnlyGlobs: paths(p, 'ownerOnlyGlobs'), testGlobs: paths(p, 'testGlobs'), appendOnlyGlobs: paths(p, 'appendOnlyGlobs') };
  const base = p.base_sha
    ? (await readText(dir, ['rev-parse', '--verify', `${p.base_sha}^{commit}`], signal)).trim()
    : (await readText(dir, ['merge-base', head, `refs/remotes/origin/${p.project.main_branch}`], signal)).trim();

  const changes: GuardChange[] = [];
  const versions: NonNullable<GuardInput['versions']> = [];
  for (const { status, path } of parseNameStatus(await readText(dir, [...DIFF, '--name-status', '-z', base, head], signal))) {
    if (status === 'M') changes.push({ status, path, ...await changedLines(dir, base, head, path, signal) });
    // A new test file is read for what would leave other tests out. As text, so that no attribute can hide its lines.
    else if (status === 'A' && config.testGlobs.some((glob) => matchesGlob(path, glob))) {
      changes.push({ status, path, addedLines: (await changedLines(dir, base, head, path, signal, ['--text'])).addedLines });
    } else changes.push({ status, path });
    if (path === 'manifest.json' || path.endsWith('/manifest.json')) {
      versions.push({
        path,
        before: status === 'A' ? '' : versionIn(await readText(dir, ['cat-file', 'blob', `${base}:${path}`], signal)),
        after: status === 'D' ? '' : versionIn(await readText(dir, ['cat-file', 'blob', `${head}:${path}`], signal)),
      });
    }
  }
  // A submodule's commit counts, its files are not looked into: git would run there, and obey the config found there.
  const left = await read(dir, ['status', '--porcelain', '--untracked-files=no', '--ignore-submodules=dirty'], signal);
  return { changes, versions, uncommitted: left.length > 0, task, config };
}

/** `git diff --name-status -z`: a status and a path by turns, each ended by a NUL. */
function parseNameStatus(out: string): Pick<GuardChange, 'status' | 'path'>[] {
  const fields = out.split('\0').slice(0, -1);
  const changes: Pick<GuardChange, 'status' | 'path'>[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    const status = fields[i] === 'T' ? 'M' : fields[i];
    const path = fields[i + 1];
    if ((status !== 'A' && status !== 'M' && status !== 'D') || !path) throw new Error(`git diff gave a change that is not understood: ${fields[i]} ${path ?? ''}`);
    changes.push({ status, path });
  }
  return changes;
}

type Lines = Required<Pick<GuardChange, 'removedLines' | 'addedLines'>>;

/** A change whose lines cannot be shown counts as one that lost a line: nobody can tell that it did not. */
const unseen = (): Lines => ({ removedLines: ['(the lines of this file cannot be shown: it is binary or too big)'], addedLines: [] });

async function changedLines(dir: string, base: string, head: string, path: string, signal?: AbortSignal, extra: string[] = []): Promise<Lines> {
  try {
    return parsePatch(await readText(dir, [...DIFF, ...extra, '-U0', base, head, '--', path], signal));
  } catch (e) {
    if (e instanceof TooLong) return unseen();
    throw e;
  }
}

/**
 * The lines a patch of one file removes and adds. Each hunk says how many lines it holds, and that count, not the look
 * of a line, tells the file's own lines from the headers: a removed `-- note` reads `--- note` here.
 */
function parsePatch(patch: string): Lines {
  // No patch for a file that did change: its name is not valid text, so git could not be asked about it.
  if (!patch.startsWith('diff --git ')) return unseen();
  const found: Lines = { removedLines: [], addedLines: [] };
  const lines = patch.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('Binary files ')) return unseen();
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(lines[i]);
    if (!hunk) continue;
    let before = Number(hunk[1] ?? 1), after = Number(hunk[2] ?? 1);
    const removed: string[] = [], added: string[] = [];
    let unended: string | undefined;
    while (before > 0 || after > 0) {
      const line = lines[++i];
      if (line?.startsWith('-')) { removed.push(line.slice(1)); before--; }
      else if (line?.startsWith('+')) { added.push(line.slice(1)); after--; }
      else if (line?.startsWith(' ')) { before--; after--; }
      else if (line?.startsWith('\\')) unended = removed.at(-1);
      else throw new Error('git diff gave a patch that ends too early');
    }
    // A last line without a line end shows as removed and added again when text is put after it. It was not lost.
    const again = unended === undefined ? -1 : added.indexOf(unended);
    if (again >= 0) { removed.pop(); added.splice(again, 1); }
    for (const line of removed) found.removedLines.push(line);
    for (const line of added) found.addedLines.push(line);
  }
  return found;
}

/** The "version" a manifest names; '' when it names none or cannot be read as JSON. */
function versionIn(manifest: string): string {
  try {
    const version = (JSON.parse(manifest) as { version?: unknown } | null)?.version;
    return version === undefined || version === null ? '' : typeof version === 'string' ? version : JSON.stringify(version);
  } catch { return ''; }
}
