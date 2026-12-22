import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Layering rule: the engine (server/engine, roles included) does not depend on the routes.
const ENGINE = new URL('../server/engine', import.meta.url).pathname;

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tsFiles(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []);
}

/** Every line that imports or re-exports from a path that goes into a `routes/` folder. */
function routeImports(source: string): { line: number; text: string }[] {
  const found: { line: number; text: string }[] = [];
  // Whole statements: `import ... from '...'`, `export ... from '...'`, `import '...'`, and `import('...')`.
  const statement = /\b(?:import|export)\b[^;'"]*?(?:from\s*)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]/g;
  for (const m of source.matchAll(statement)) {
    const path = m[1] ?? m[2];
    if (/(^|\/)routes\//.test(path)) found.push({ line: source.slice(0, m.index).split('\n').length, text: m[0].replace(/\s+/g, ' ') });
  }
  return found;
}

test('the checker finds route imports of every written form', () => {
  const src = [
    "import { a } from '../routes/plan.ts';",
    "import type { B } from '../../routes/x.ts';",
    "export { c } from '../routes/y.ts';",
    "import {",
    "  d,",
    "} from '../routes/z.ts';",
    "import '../routes/side.ts';",
    "const m = await import('../routes/lazy.ts');",
    "import { ok } from './waiting.ts';",
  ].join('\n');
  assert.deepEqual(routeImports(src).map((f) => f.line), [1, 2, 3, 4, 7, 8]);
});

test('no file under server/engine imports from the routes', () => {
  const files = tsFiles(ENGINE);
  assert.ok(files.some((f) => f.includes('/roles/')), 'the roles folder is read too');
  const offences = files.flatMap((f) =>
    routeImports(readFileSync(f, 'utf8')).map((o) => `${f.slice(ENGINE.length - 'server/engine'.length)}:${o.line} ${o.text}`));
  assert.deepEqual(offences, [], `the engine must not depend on the routes:\n${offences.join('\n')}`);
});
