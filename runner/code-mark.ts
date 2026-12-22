// What the runner's package holds, and a short mark of its content. The server and an installed runner both work the mark
// out from their own files, so the server can tell a runner that still runs older code. node: imports only, because the
// package carries no installed packages.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** The only things the package holds, as paths from the repo root. */
export const PACKAGE_ENTRIES = ['runner', 'shared', 'package.json'] as const;

// Folders (at any depth) that never go in: dependencies, tests, build output, history, and the data folder.
const EXCLUDED_DIRS = new Set(['node_modules', 'test', 'tests', 'dist', 'data', '.git']);

/**
 * True when a name must never be in the package. Takes the path from the repo root ("runner/x.sqlite"). It looks at
 * every part of the path, so a folder that is left out takes everything under it, and compares case-insensitively.
 */
export function isExcluded(path: string): boolean {
  const parts = path.split(/[\\/]+/).filter(Boolean).map((p) => p.toLowerCase());
  return parts.some((name) =>
    EXCLUDED_DIRS.has(name)
    || name === '.env' || name.startsWith('.env.') || name.endsWith('.env')
    || /\.(db|db3|sqlite|sqlite3|pem|key)$/.test(name)
    || /-(wal|shm|journal)$/.test(name));
}

/**
 * 12 hex characters of a sha256 over the path and content of every ordinary file the package holds under `root`, in a
 * fixed order. Times, owners, modes, links and left-out files do not count, so an unpacked or copied runner gives the
 * same mark as the folder it came from. Null when `root` holds no runner/index.ts.
 */
export function codeMark(root: string): string | null {
  const hash = createHash('sha256');
  let hasRunner = false;
  const walk = (rel: string): void => {
    if (isExcluded(rel)) return;
    const st = lstatSync(join(root, rel)); // lstat: a link is never followed, and never counted
    if (st.isDirectory()) {
      for (const name of readdirSync(join(root, rel)).sort()) walk(`${rel}/${name}`);
    } else if (st.isFile()) {
      const data = readFileSync(join(root, rel));
      hash.update(`${rel}\0${data.length}\0`).update(data);
      if (rel === 'runner/index.ts') hasRunner = true;
    }
  };
  for (const entry of PACKAGE_ENTRIES) {
    try { walk(entry); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  }
  return hasRunner ? hash.digest('hex').slice(0, 12) : null;
}
