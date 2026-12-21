// Every file the runner imports must be in the package the server hands out, and the runner may import no installed
// packages: the package carries no node_modules and the installer runs no npm install.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { PACKAGE_ENTRIES, isExcluded } from '../server/routes/runner-package.ts';
import { setup } from './helpers/server.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

interface Reached { files: string[]; missing: string[]; bare: { file: string; spec: string }[] }

/** The specifiers a source file imports: static `import/export ... from`, side-effect imports and `import('...')`. */
function specifiers(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const found: string[] = [];
  const fromRe = /^\s*(?:import|export)\b[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/gm;
  const sideRe = /^\s*import\s*['"]([^'"]+)['"]/gm;
  const dynRe = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const re of [fromRe, sideRe, dynRe]) for (const m of code.matchAll(re)) found.push(m[1]);
  return found;
}

/** Starts at one file and follows every relative import. Paths are from `root`, with forward slashes. */
function reach(root: string, start: string): Reached {
  const out: Reached = { files: [], missing: [], bare: [] };
  const seen = new Set<string>();
  const visit = (rel: string): void => {
    if (seen.has(rel)) return;
    seen.add(rel);
    const abs = join(root, rel);
    if (!existsSync(abs)) { out.missing.push(rel); return; }
    out.files.push(rel);
    for (const spec of specifiers(readFileSync(abs, 'utf8'))) {
      if (spec.startsWith('.')) visit(relative(root, resolve(dirname(abs), spec)).split('\\').join('/'));
      else if (!spec.startsWith('node:')) out.bare.push({ file: rel, spec });
    }
  };
  visit(start);
  return out;
}

const inEntries = (path: string) => PACKAGE_ENTRIES.some((e) => path === e || path.startsWith(`${e}/`));

/** Why a reached file cannot be in the package; empty when all is well. */
function problems(r: Reached): string[] {
  return [
    ...r.missing.map((f) => `${f} is imported but does not exist`),
    ...r.files.filter((f) => !inEntries(f) || isExcluded(f)).map((f) => `${f} is imported but the package leaves it out`),
    ...r.bare.map((b) => `${b.file} imports ${b.spec}, an installed package`),
  ];
}

/** The names in a ustar archive (gzipped), as the install script's tar would list them. */
function tarNames(gz: Buffer): string[] {
  const tar = gunzipSync(gz);
  const names: string[] = [];
  const field = (h: Buffer, from: number, len: number) => h.subarray(from, from + len).toString('utf8').replace(/\0.*$/s, '');
  for (let at = 0; at + 512 <= tar.length;) {
    const h = tar.subarray(at, at + 512);
    if (h.every((b) => b === 0)) break;
    const prefix = field(h, 345, 155);
    names.push((prefix ? `${prefix}/` : '') + field(h, 0, 100));
    const size = parseInt(field(h, 124, 12).trim() || '0', 8);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

const real = reach(ROOT, 'runner/index.ts');

test('the walker follows the runner from runner/index.ts into runner/ and shared/', () => {
  assert.ok(real.files.includes('runner/index.ts'));
  assert.ok(real.files.some((f) => f.startsWith('runner/') && f !== 'runner/index.ts'));
  assert.ok(real.files.some((f) => f.startsWith('shared/')));
});

test('every file the runner imports exists and is under an entry the package holds', () => {
  assert.deepEqual(real.missing, []);
  for (const f of real.files) {
    assert.ok(inEntries(f), `${f} is not under ${PACKAGE_ENTRIES.join(', ')}`);
    assert.equal(isExcluded(f), false, `${f} is left out of the package`);
  }
});

test('every file the runner imports is in the package the server hands out (GET /runner-package.tgz)', async (t) => {
  const s = setup();
  t.after(() => s.close());
  const res = await s.raw('/runner-package.tgz');
  assert.equal(res.status, 200);
  const names = new Set(tarNames(Buffer.from(await res.arrayBuffer())));
  const absent = real.files.filter((f) => !names.has(f));
  assert.deepEqual(absent, [], `files the runner imports but the archive lacks: ${absent.join(', ')}`);
});

test('the runner imports no installed packages: every non-relative import starts with node:', () => {
  assert.deepEqual(real.bare, []);
});

test('the walker reports an import of a file the package leaves out, a missing file and a bare import (so a stray import fails in the package and no installed packages checks)', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'vibmngr-imports-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (rel: string, text: string) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); };
  put('runner/index.ts', [
    "import { a } from './a.ts';",
    "import type { H } from '../test/helper.ts';",
    "export { b } from '../node_modules/dep/index.ts';",
    "import { readFile } from 'node:fs/promises';",
    "import { Hono } from 'hono';",
    "const m = await import('./gone.ts');",
    "// import { x } from '../server/ignored.ts';",
  ].join('\n'));
  put('runner/a.ts', "import {\n  s,\n} from '../shared/s.ts';\nexport const a = 1;\n");
  put('shared/s.ts', 'export const s = 1;\n');
  put('test/helper.ts', 'export type H = 1;\n');
  put('node_modules/dep/index.ts', 'export const b = 1;\n');
  const r = reach(root, 'runner/index.ts');
  assert.deepEqual(r.files.sort(), ['node_modules/dep/index.ts', 'runner/a.ts', 'runner/index.ts', 'shared/s.ts', 'test/helper.ts']);
  assert.deepEqual(r.missing, ['runner/gone.ts']);
  assert.deepEqual(r.bare, [{ file: 'runner/index.ts', spec: 'hono' }]);
  const found = problems(r);
  assert.ok(found.some((p) => p.startsWith('test/helper.ts ')), found.join('\n'));
  assert.ok(found.some((p) => p.startsWith('node_modules/dep/index.ts ')), found.join('\n'));
  assert.ok(found.some((p) => p.includes('runner/gone.ts')));
  assert.ok(found.some((p) => p.includes('hono')));
  assert.equal(found.length, 4);
  assert.deepEqual(problems(real), []);
});
