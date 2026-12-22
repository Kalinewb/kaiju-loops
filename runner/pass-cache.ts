// The passes already seen, so the same command is not run twice on the same files. One small file per pass in a
// folder the caller gives (one folder per project), named by the tree, the command and what it expects. A pass lasts
// 7 days. Only a tree that is committed and clean has passes. The cache can only save time: anything that goes wrong
// with it (a damaged entry, a folder that cannot be written) is a miss, never a different result.
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { exec, gitEnv } from './process.ts';

export const PASS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ENTRY = /^[0-9a-f]{64}\.json$/;

export interface PassKey { tree: string; cmd: string; expect: string }
export interface Pass { exit: number | null }
export interface PassCache {
  find(key: PassKey): Pass | null;
  /** `ratchet`: the command only passed because its failures were already known. Such a pass is not kept. */
  remember(key: PassKey, pass: Pass & { ratchet?: boolean }): void;
}

/** Whether `tree` is what is checked out in `cwd` with nothing changed or new. Ignored files do not count. */
export async function isCleanTree(cwd: string, tree: string): Promise<boolean> {
  const head = await exec('git', ['rev-parse', '-q', '--verify', 'HEAD^{tree}'], { cwd, env: gitEnv() });
  if (head.code !== 0 || head.stdout.trim() !== tree) return false;
  // Not looked into: git would run `status` inside a submodule, and obey the config a check could have put there.
  const status = await exec('git', ['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=dirty'], { cwd, env: gitEnv() });
  return status.code === 0 && status.stdout === '';
}

/** The entry in a file, or null when it is missing, damaged or older than 7 days. */
function read(file: string, now: number): { at: number; exit: number | null } | null {
  try {
    const e = JSON.parse(readFileSync(file, 'utf8')) as { at?: unknown; exit?: unknown } | null;
    if (!e || typeof e.at !== 'number' || !(e.exit === null || typeof e.exit === 'number')) return null;
    const age = now - e.at;
    return age >= 0 && age < PASS_TTL_MS ? { at: e.at, exit: e.exit } : null;
  } catch { return null; }
}

/** Opens the cache in `dir` and removes the entries that are no longer good. */
export function openPassCache(dir: string, clock: () => number): PassCache {
  const file = (k: PassKey) => join(dir, `${createHash('sha256').update(JSON.stringify([k.tree, k.cmd, k.expect])).digest('hex')}.json`);
  try {
    const now = clock();
    for (const name of readdirSync(dir)) if (ENTRY.test(name) && !read(join(dir, name), now)) rmSync(join(dir, name), { force: true });
  } catch { /* no folder yet, or not ours to tidy */ }
  return {
    find(key) {
      const e = read(file(key), clock());
      return e && { exit: e.exit };
    },
    remember(key, pass) {
      if (pass.ratchet) return;
      const path = file(key);
      try {
        mkdirSync(dir, { recursive: true });
        // Written beside and renamed, so another job never reads half an entry.
        writeFileSync(`${path}.${process.pid}.tmp`, JSON.stringify({ at: clock(), exit: pass.exit }));
        renameSync(`${path}.${process.pid}.tmp`, path);
      } catch { /* not kept: the command simply runs again next time */ }
    },
  };
}
