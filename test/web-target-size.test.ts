// AGENTS.md rule 10 and GOALS.md section 1: every target is at least 44 px.
// Scans the .tsx files under web/src for an interactive tag whose Tailwind size is below the target.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const webSrc = join(root, 'web/src');

const INTERACTIVE = new Set(['button', 'a', 'input', 'select', 'textarea', 'summary', 'Link', 'NavLink', 'Button', 'LinkButton']);
const TARGET_PX = 44;

// h-, min-h-, w-, min-w- or size- with 0.5 to 10 (Tailwind spacing units of 4 px), or an arbitrary px/rem value under the target.
const SIZE = /(?<![\w-])(?:[\w-]+:)*!?(?:min-h|min-w|h|w|size)-(?:(\d+(?:\.5)?)|\[(\d*\.?\d+)(px|rem)\])(?![\w.\-[])/g;

/** True when the Tailwind class text holds a size below the 44 px target. */
function holdsSmallSize(text: string): boolean {
  for (const m of text.matchAll(SIZE)) {
    if (m[1] !== undefined) {
      const n = Number(m[1]);
      if (n >= 0.5 && n <= 10) return true;
    } else {
      const px = Number(m[2]) * (m[3] === 'rem' ? 16 : 1);
      if (px < TARGET_PX) return true;
    }
  }
  return false;
}

/** The text of a JSX opening tag from `<` to its closing `>`, skipping quotes and braces. */
function tagEnd(src: string, from: number): number {
  let depth = 0;
  let quote = '';
  for (let i = from; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '{') depth++;
    else if (c === '}') depth--;
    else if (c === '>' && depth <= 0) return i;
  }
  return src.length - 1;
}

/** Each interactive tag in `src` sized below the target, as its 1-based line and its text. */
export function smallTargets(src: string): { line: number; tag: string }[] {
  const out: { line: number; tag: string }[] = [];
  for (const m of src.matchAll(/<([A-Za-z][\w]*)(?=[\s/>])/g)) {
    if (!INTERACTIVE.has(m[1])) continue;
    const start = m.index!;
    const tag = src.slice(start, tagEnd(src, start + m[0].length) + 1);
    if (m[1] === 'input' && /\btype=["']?(?:checkbox|radio)\b/.test(tag)) continue;
    if (holdsSmallSize(tag)) out.push({ line: src.slice(0, start).split('\n').length, tag });
  }
  return out;
}

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? tsxFiles(p) : e.name.endsWith('.tsx') ? [p] : [];
  });
}

test('the scanner flags interactive tags sized below 44 px', () => {
  for (const s of [
    '<button className="h-8 px-2">',
    '<a className="w-6" href="/x">',
    '<input className="h-9" />',
    '<Link to="/now" className="min-h-10">',
    '<button\n  className="size-6">',
    '<select className="h-[30px]">',
    '<Button onClick={() => go()} className="md:h-6">',
  ])
    assert.equal(smallTargets(s).length, 1, `should flag: ${s}`);
});

test('the scanner leaves big targets and non-interactive tags alone', () => {
  for (const s of [
    '<button className="min-h-target">',
    '<button className="h-11">',
    '<button className="size-12">',
    '<input type="checkbox" className="size-5" />',
    '<input type="radio" className="size-5" />',
    '<div className="h-8" role="img">',
    '<span className="size-2.5">',
    '<button className="min-w-0">',
    '<button className="h-[44px]">',
  ])
    assert.deepEqual(smallTargets(s), [], `should not flag: ${s}`);
});

test('no .tsx file under web/src holds an interactive tag sized below 44 px', () => {
  const files = tsxFiles(webSrc);
  assert.ok(files.length > 0, 'found no .tsx files to scan');
  const found: string[] = [];
  for (const f of files)
    for (const { line, tag } of smallTargets(readFileSync(f, 'utf8')))
      found.push(`${relative(root, f)}:${line}: ${tag.split('\n')[0].trim()}`);
  assert.deepEqual(found, [], `target under 44 px (use min-h-target / min-w-target):\n${found.join('\n')}`);
});
