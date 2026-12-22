// AGENTS.md rule 10, wider: palette classes, colour keywords, and raw colours in .css and .ts under web/src.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { holdsColourKeyword, holdsPaletteClass, holdsRawColour } from './helpers/raw-colour.ts';

const root = new URL('..', import.meta.url).pathname;
const webSrc = join(root, 'web/src');
const tokens = join(webSrc, 'styles/tokens.css');

function files(dir: string, ext: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? files(p, ext) : e.name.endsWith(ext) ? [p] : [];
  });
}

function scan(list: string[], check: (line: string) => boolean): string[] {
  const found: string[] = [];
  for (const f of list)
    readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      if (check(line)) found.push(`${relative(root, f)}:${i + 1}: ${line.trim()}`);
    });
  return found;
}

test('the scanner flags palette classes and colour keywords in a style prop', () => {
  for (const s of ['className="bg-red-500"', 'text-slate-700', 'bg-white', 'text-black', "style={{ color: 'red' }}", "style={{ backgroundColor: 'white' }}", 'hover:border-blue-300'])
    assert.ok(holdsPaletteClass(s) || holdsColourKeyword(s), `should flag: ${s}`);
});

test('the scanner leaves the token classes alone', () => {
  for (const s of ['text-warn', 'bg-panel', 'border-line', 'text-accfg', 'bg-scrim', "style={{ color: 'var(--warn)' }}"]) {
    assert.equal(holdsPaletteClass(s), false, `should not flag: ${s}`);
    assert.equal(holdsColourKeyword(s), false, `should not flag: ${s}`);
  }
});

test('no .tsx file under web/src holds a palette class or a colour keyword in a style prop', () => {
  const list = files(webSrc, '.tsx');
  assert.ok(list.length > 0, 'found no .tsx files to scan');
  const found = scan(list, (l) => holdsPaletteClass(l) || holdsColourKeyword(l));
  assert.deepEqual(found, [], `palette colour in markup (use the tokens):\n${found.join('\n')}`);
});

test('no other .css file and no .ts file under web/src holds a raw colour', () => {
  const css = files(webSrc, '.css').filter((f) => f !== tokens);
  const ts = files(webSrc, '.ts');
  assert.ok(ts.length > 0, 'found no .ts files to scan');
  const found = scan([...css, ...ts], (l) => holdsRawColour(l) || holdsPaletteClass(l) || holdsColourKeyword(l));
  assert.deepEqual(found, [], `raw colour outside tokens.css (use the tokens):\n${found.join('\n')}`);
});
