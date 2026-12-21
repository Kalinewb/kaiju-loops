import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { WORD_CODES } from '../shared/words.ts';

// Files whose own helper of the same name takes something other than a word code first.
// runner/deploy.ts: its local say(code, tech, plain) records a deploy outcome with its own DeployCode.
const EXEMPT_FILES = new Set(['runner/deploy.ts']);

const ROOTS = ['server', 'runner', 'shared', 'web/src'];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { if (name !== 'node_modules') walk(p, out); }
    else if (/\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

// words('x'  say('x'  refusal(409, 'x'  wordRefusal(409, 'x'  (plain string literal only)
const CALL = /(?<![\w.$])(?:(?:words|say)\(\s*|(?:refusal|wordRefusal)\(\s*\d+\s*,\s*)(['"])([A-Za-z0-9_]+)\1/g;

test('every literal word code in the code is a key of the words table', () => {
  const known = new Set<string>(WORD_CODES);
  const found: { file: string; code: string }[] = [];
  for (const root of ROOTS) {
    for (const file of walk(root)) {
      if (EXEMPT_FILES.has(file)) continue;
      const src = readFileSync(file, 'utf8');
      for (const m of src.matchAll(CALL)) found.push({ file, code: m[2]! });
    }
  }
  assert.ok(found.length >= 50, `only ${found.length} codes collected: the pattern is broken`);
  const bad = found.filter((f) => !known.has(f.code)).map((f) => `${f.file}: ${f.code}`);
  assert.deepEqual([...new Set(bad)], [], `codes not in shared/words.ts:\n${bad.join('\n')}`);
});

test('the pattern finds a mistyped code', () => {
  const hit = [...`words('assign_autoo')`.matchAll(CALL)].map((m) => m[2]);
  assert.deepEqual(hit, ['assign_autoo']);
  assert.ok(!new Set<string>(WORD_CODES).has('assign_autoo'));
});
