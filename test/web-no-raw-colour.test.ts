// AGENTS.md rule 10: markup never holds a raw colour. Only web/src/styles/tokens.css may.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const webSrc = join(root, 'web/src');

// A hex colour (3, 4, 6 or 8 digits), except a `#` that opens an href (an anchor such as href="#top").
const HEX = /(?<!href=["'{`])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{4}|[0-9a-f]{3})\b/i;
const FUNCTIONS = /\b(?:rgba?|hsla?|oklch)\(/i;
const ARBITRARY = /\b[a-z-]+-\[(?:#|rgba?|hsla?|oklch)/i;

/** True when the line holds a raw colour. */
export function holdsRawColour(line: string): boolean {
  return HEX.test(line) || FUNCTIONS.test(line) || ARBITRARY.test(line);
}

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? tsxFiles(p) : e.name.endsWith('.tsx') ? [p] : [];
  });
}

test('the scanner flags raw colours', () => {
  for (const s of ['className="text-[#ff0000]"', "style={{ color: '#abc' }}", 'rgb(1, 2, 3)', 'rgba(1, 2, 3, 0.5)', 'hsl(10 20% 30%)', 'hsla(10, 20%, 30%, 1)', 'oklch(0.5 0.1 200)', 'bg-[#fff]', 'text-[rgb(1,2,3)]', 'border-[hsl(1,2%,3%)]', "color: '#12345678'"])
    assert.ok(holdsRawColour(s), `should flag: ${s}`);
});

test('the scanner leaves tokens, ordinary classes and anchors alone', () => {
  for (const s of ['className="text-warn"', 'bg-surface', 'min-h-target', '<a href="#top">Top</a>', "<a href='#top'>Top</a>", '<a href="#add">Add</a>', 'border-[length:1px]'])
    assert.equal(holdsRawColour(s), false, `should not flag: ${s}`);
});

test('no .tsx file under web/src holds a raw colour', () => {
  const files = tsxFiles(webSrc);
  assert.ok(files.length > 0, 'found no .tsx files to scan');
  const found: string[] = [];
  for (const f of files)
    readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      if (holdsRawColour(line)) found.push(`${relative(root, f)}:${i + 1}: ${line.trim()}`);
    });
  assert.deepEqual(found, [], `raw colour in markup (use the tokens):\n${found.join('\n')}`);
});
