// Build step for web/public/sw.js: writes this build's version and file list into the copied sw.js,
// so each deploy installs a fresh service worker and deletes the old shell. Used by vite.config.ts.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const BUILD_LINE = "const BUILD = 'dev';";
const ASSETS_LINE = 'const BUILD_ASSETS = [];';

/** Files the shell needs offline: every built file except the worker itself, the manifest source maps and licence texts. Never /api/. */
export function shellFiles(files: string[]): string[] {
  return files
    .map((f) => '/' + f.split(sep).join('/').replace(/^\/+/, ''))
    .filter((p) => p !== '/sw.js' && p !== '/index.html' && p !== '/manifest.webmanifest' && !p.endsWith('.map') && !p.endsWith('.txt') && !p.startsWith('/api/'))
    .sort();
}

/** Returns sw.js with the version and file list filled in. The version changes whenever any shell file changes. */
export function stampServiceWorker(source: string, files: { path: string; bytes: Uint8Array }[]): string {
  if (!source.includes(BUILD_LINE) || !source.includes(ASSETS_LINE)) {
    throw new Error(`web/public/sw.js must contain the lines ${BUILD_LINE} and ${ASSETS_LINE} so the build can fill them in.`);
  }
  const hash = createHash('sha256');
  for (const f of [...files].sort((a, b) => a.path.localeCompare(b.path))) hash.update(f.path).update('\0').update(f.bytes).update('\0');
  const version = hash.digest('hex').slice(0, 16);
  const assets = shellFiles(files.map((f) => f.path));
  return source.replace(BUILD_LINE, `const BUILD = ${JSON.stringify(version)};`).replace(ASSETS_LINE, `const BUILD_ASSETS = ${JSON.stringify(assets)};`);
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
}

/** Stamps outDir/sw.js in place after Vite has written the build. */
export function stampBuiltServiceWorker(outDir: string): void {
  const swPath = join(outDir, 'sw.js');
  const files = walk(outDir)
    .map((abs) => relative(outDir, abs))
    .filter((rel) => rel !== 'sw.js')
    .map((rel) => ({ path: rel.split(sep).join('/'), bytes: readFileSync(join(outDir, rel)) }));
  writeFileSync(swPath, stampServiceWorker(readFileSync(swPath, 'utf8'), files));
}
