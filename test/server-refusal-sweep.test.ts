// A sweep over server/: every hand-built `new HttpError(` carries a word code, so no bare sentence can come back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const HELPER = 'server/http/refusal.ts';

export interface Finding { file: string; line: number; text: string }

/** The text of the call starting at `start` (at its opening parenthesis), up to the matching closing one. */
function callText(src: string, start: number): string {
  let depth = 0;
  let quote = '';
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return src.slice(start, i + 1);
  }
  return src.slice(start);
}

/** Every `new HttpError(` call in `src` whose text lacks the word `code`. */
export function findBareRefusals(file: string, src: string): Finding[] {
  const found: Finding[] = [];
  const re = /new HttpError\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const text = callText(src, m.index + m[0].length - 1);
    if (/\bcode\b/.test(text)) continue;
    found.push({ file, line: src.slice(0, m.index).split('\n').length, text: 'new HttpError' + text });
  }
  return found;
}

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tsFiles(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []);
}

/** Leftovers, keyed by 'file: text of the call' (no line number, so unrelated edits do not stale them), each with its reason. */
const EXEMPT: Record<string, string> = {
  'server/http/errors.ts: new HttpError(401, refused)':
    'recheckCaller: the sentence comes from the guard, which owns its wording',
  "server/http/guard.ts: new HttpError(400, (e as Error).message)":
    "tokens.create's own message is passed through; the guard owns it",
};

const swept = tsFiles(join(ROOT, 'server')).map((f) => relative(ROOT, f)).filter((f) => f !== HELPER);
const findings = swept.flatMap((f) => findBareRefusals(f, readFileSync(join(ROOT, f), 'utf8')));
const keyOf = (f: Finding) => `${f.file}: ${f.text}`;

test('every new HttpError( in server/ has a word code, or is on the EXEMPT list', () => {
  const bare = findings.filter((f) => !(keyOf(f) in EXEMPT)).map((f) => `${f.file}:${f.line} ${f.text}`);
  assert.deepEqual(bare, [], 'give the refusal a word code (refusal() from server/http/refusal.ts), or add it to EXEMPT with a reason');
});

test('every EXEMPT entry still matches a call', () => {
  const keys = new Set(findings.map(keyOf));
  const stale = Object.keys(EXEMPT).filter((k) => !keys.has(k));
  assert.deepEqual(stale, [], 'remove EXEMPT entries that no longer match a call');
  for (const reason of Object.values(EXEMPT)) assert.ok(reason.length > 0);
});

test('the scanner can fail: a bare call is one finding, a coded one none', () => {
  assert.equal(findBareRefusals('x.ts', "throw new HttpError(400, 'x');").length, 1);
  assert.equal(findBareRefusals('x.ts', "throw new HttpError(400, 'a (b', { code: 'c' });").length, 0);
  assert.equal(findBareRefusals('x.ts', "new HttpError(400, f('x')); const code = 1;").length, 1);
});
