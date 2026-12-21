// Serves the runner's code at /runner-package.tgz, which the install script downloads. Open on purpose: a new machine has
// no login and no token yet. Because anyone can fetch it, it is built from an allow-list (runner/, shared/ and
// package.json) and every file that could hold a secret or data is left out, even when one sits inside those folders.
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { lstat, readdir, readFile } from 'node:fs/promises';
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

/** Splits a path into the ustar name (up to 100 bytes) and prefix (up to 155 bytes) fields, cutting at a "/". Throws when it cannot fit. */
function splitPath(path: string): { name: Buffer; prefix: Buffer } {
  const whole = Buffer.from(path);
  if (whole.length <= 100) return { name: whole, prefix: Buffer.alloc(0) };
  for (let i = path.length - 1; i > 0; i--) {
    if (path[i] !== '/') continue;
    const prefix = Buffer.from(path.slice(0, i));
    const name = Buffer.from(path.slice(i + 1));
    if (prefix.length <= 155 && name.length <= 100 && name.length > 0) return { name, prefix };
  }
  throw new Error('path too long for a tar header');
}

const octal = (n: number, width: number) => Buffer.from(Math.trunc(n).toString(8).padStart(width - 1, '0') + '\0');

/** One 512-byte ustar header: owner 0, mode 0644 for files and 0755 for folders, the file's own mtime. */
function header(path: string, isDir: boolean, size: number, mtimeSec: number): Buffer {
  const { name, prefix } = splitPath(isDir ? `${path}/` : path);
  const h = Buffer.alloc(512);
  name.copy(h, 0);
  octal(isDir ? 0o755 : 0o644, 8).copy(h, 100);
  octal(0, 8).copy(h, 108); // uid
  octal(0, 8).copy(h, 116); // gid
  octal(size, 12).copy(h, 124);
  octal(Math.max(0, mtimeSec), 12).copy(h, 136);
  h.fill(0x20, 148, 156); // checksum counts as spaces while it is worked out
  h[156] = isDir ? 0x35 : 0x30; // '5' folder, '0' file
  h.write('ustar\0', 257, 'latin1');
  h.write('00', 263, 'latin1');
  prefix.copy(h, 345);
  let sum = 0;
  for (const byte of h) sum += byte;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'latin1');
  return h;
}

/** Writes the files as a ustar archive and gzips it, with node's own zlib: the same bytes on Linux and macOS, and no program to run. */
async function pack(root: string, files: string[]): Promise<Buffer> {
  const parts: Buffer[] = [];
  for (const rel of files) {
    const st = await lstat(join(root, rel));
    if (st.isDirectory()) {
      parts.push(header(rel, true, 0, Math.floor(st.mtimeMs / 1000)));
    } else {
      const data = await readFile(join(root, rel));
      parts.push(header(rel, false, data.length, Math.floor(st.mtimeMs / 1000)), data);
      if (data.length % 512) parts.push(Buffer.alloc(512 - (data.length % 512)));
    }
  }
  parts.push(Buffer.alloc(1024)); // end of archive
  return gzipSync(Buffer.concat(parts));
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
