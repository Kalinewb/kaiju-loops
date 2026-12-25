import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as engine from '../server/engine/plain.ts';
import * as shared from '../shared/plain-sentence.ts';

// Layering rule (AGENTS.md, Layout): shared/ is used by every side, so it depends on none of them and has no I/O.
const SHARED = new URL('../shared', import.meta.url).pathname;

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tsFiles(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []);
}

/** Every import or re-export that leads to server/, runner/ or web/, or to a node: module. */
function outsideImports(source: string): { line: number; text: string }[] {
  const found: { line: number; text: string }[] = [];
  // Whole statements: `import ... from '...'`, `export ... from '...'`, `import '...'`, and `import('...')`.
  const statement = /\b(?:import|export)\b[^;'"]*?(?:from\s*)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]/g;
  for (const m of source.matchAll(statement)) {
    const path = m[1] ?? m[2];
    if (/^node:|^\.\.?\/(?:.*\/)?(?:server|runner|web)(?:\/|$)/.test(path)) {
      found.push({ line: source.slice(0, m.index).split('\n').length, text: m[0].replace(/\s+/g, ' ') });
    }
  }
  return found;
}

test('the checker finds imports that leave shared/, in every written form', () => {
  const src = [
    "import { a } from '../server/engine/plain.ts';",
    "import type { B } from '../../runner/x.ts';",
    "export { c } from '../web/src/y.ts';",
    "import {",
    "  d,",
    "} from '../server/z.ts';",
    "import '../runner/side.ts';",
    "const m = await import('../web/lazy.ts');",
    "import { readFileSync } from 'node:fs';",
    "import { ok } from './words.ts';",
  ].join('\n');
  assert.deepEqual(outsideImports(src).map((f) => f.line), [1, 2, 3, 4, 7, 8, 9]);
});

test('no file in shared/ imports from the server, the runner, the web app or node', () => {
  const files = tsFiles(SHARED);
  assert.ok(files.some((f) => f.endsWith('/plain-sentence.ts')), 'the shared folder is read');
  const offences = files.flatMap((f) =>
    outsideImports(readFileSync(f, 'utf8')).map((o) => `shared${f.slice(SHARED.length)}:${o.line} ${o.text}`));
  assert.deepEqual(offences, [], `shared/ must not depend on either side:\n${offences.join('\n')}`);
});

test('the server hands out the very same plain-sentence check, not a copy', () => {
  assert.equal(engine.readPlain, shared.readPlain);
  assert.equal(engine.MAX_PLAIN, shared.MAX_PLAIN);
  assert.equal(shared.MAX_PLAIN, 300);
});
