// Serves the runner's code at /runner-package.tgz, which the install script downloads. Open on purpose: a new machine has
// no login and no token yet. Because anyone can fetch it, it is built from an allow-list (runner/, shared/ and
// package.json) and every file that could hold a secret or data is left out, even when one sits inside those folders.
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { lstat, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Hono } from 'hono';
import type { Env, PublicTools } from '../http/guard.ts';

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** The only things the package holds, as paths from the repo root. */
export const PACKAGE_ENTRIES = ['runner', 'shared', 'package.json'] as const;
const MISSING = 'The runner package is not on this server. Ask whoever set up VibMngr to update it.';
const FAILED = 'The runner package could not be made just now. Try the same line again in a minute, or ask whoever set up VibMngr.';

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

interface Listing { files: string[]; stamp: string }

/** Every file and folder that goes in, as paths from the root, and a stamp that changes when any of them is added, removed or changed (its path, change time or size). */
async function list(root: string): Promise<Listing> {
  const files: string[] = [];
  const stamp = createHash('sha1');
  const walk = async (rel: string): Promise<void> => {
    if (isExcluded(rel)) return;
    const st = await lstat(join(root, rel)); // lstat: a link is never followed, and never included
    if (st.isDirectory()) {
      files.push(rel); // the folder itself, so the package lists runner/ and shared/ (tar is told not to recurse)
      for (const name of (await readdir(join(root, rel))).sort()) await walk(`${rel}/${name}`);
    } else if (st.isFile()) {
      files.push(rel);
      stamp.update(`${rel}\0${st.mtimeMs}\0${st.size}\0`);
    }
  };
  for (const entry of PACKAGE_ENTRIES) {
    try { await walk(entry); } catch (e: any) { if (e?.code !== 'ENOENT') throw e; }
  }
  return { files, stamp: stamp.update(files.join('\0')).digest('hex') };
}

/** Runs the system `tar` with an argument array. The list of files goes in on stdin, so no file name is ever read as an option. */
function pack(root: string, files: string[]): Promise<Buffer> {
  return new Promise((resolveBytes, reject) => {
    const tar = spawn('tar', ['-czf', '-', '-C', root, '--no-recursion', '--null', '--owner=0', '--group=0', '--numeric-owner', '-T', '-'],
      { stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let err = '';
    tar.stdout.on('data', (b: Buffer) => out.push(b));
    tar.stderr.on('data', (b: Buffer) => { if (err.length < 2000) err += b.toString(); });
    tar.on('error', reject);
    tar.on('close', (code) => code === 0 ? resolveBytes(Buffer.concat(out)) : reject(new Error(`tar exited with ${code}: ${err}`)));
    tar.stdin.on('error', () => { /* tar stopped early; its exit code says why */ });
    tar.stdin.end(files.join('\0') + '\0');
  });
}

export interface RunnerPackageOptions {
  /** The repo root. Defaults to this program's own folder. */
  root?: string;
}

/**
 * Registered before the login check (see GuardOptions.publicRoutes). HEAD is answered from the same handler, without a body.
 * The archive is kept until a file in it changes, so a deploy is served at once and a busy server does not pack on every request.
 */
export function runnerPackageRoute(app: Hono<Env>, _tools?: PublicTools, options: RunnerPackageOptions = {}) {
  const root = options.root ?? APP_ROOT;
  let cached: { stamp: string; bytes: Buffer } | undefined;
  app.get('/runner-package.tgz', async (c) => {
    let bytes: Buffer;
    try {
      const { files, stamp } = await list(root);
      if (!files.some((f) => f.startsWith('runner/')) || !files.includes('package.json')) {
        return c.text(MISSING, 404, { 'cache-control': 'no-cache' });
      }
      if (cached?.stamp !== stamp) cached = { stamp, bytes: await pack(root, files) };
      bytes = cached.bytes;
    } catch {
      return c.text(FAILED, 500, { 'cache-control': 'no-cache' });
    }
    return c.body(new Uint8Array(bytes), 200, {
      'content-type': 'application/gzip',
      'content-disposition': 'attachment; filename="runner-package.tgz"',
      'cache-control': 'no-cache',
    });
  });
}
