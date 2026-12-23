// The wording table is put together from one file per area (shared/words-*.ts). These tests keep a code from standing
// twice (spreading the objects together would hide it without a word) and keep every area file part of the table.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { WORD_CODES, words } from '../shared/words.ts';

const SHARED = new URL('../shared/', import.meta.url);
const FILES = readdirSync(SHARED).filter((f) => /^words-.*\.ts$/.test(f) && f !== 'words-parts.ts').sort();

interface Entry { tech: unknown; plain: unknown }
const isEntry = (v: unknown): v is Entry => typeof v === 'object' && v !== null && typeof (v as Entry).tech === 'function' && typeof (v as Entry).plain === 'function';

/** Every exported object of wordings in one area file; the exported lists of codes are arrays and are left out. */
async function objects(file: string): Promise<Record<string, unknown>[]> {
  const mod = (await import(new URL(file, SHARED).href)) as Record<string, unknown>;
  return Object.values(mod).filter((v): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v));
}

const areas = await Promise.all(FILES.map(async (file) => ({ file, codes: (await objects(file)).flatMap((o) => Object.entries(o)) })));

test('no code stands in two objects, and every code of an area is in the table', () => {
  const all = areas.flatMap((a) => a.codes.map(([code]) => code));
  const twice = all.filter((code, i) => all.indexOf(code) !== i);
  assert.deepEqual(twice, [], `codes written twice: ${twice.join(', ')}`);
  assert.equal(all.length, WORD_CODES.length);
  const known = new Set<string>(WORD_CODES);
  for (const { file, codes } of areas) for (const [code, entry] of codes) {
    assert.ok(known.has(code), `${file}: ${code} is not in shared/words.ts, so its object is not put into the table`);
    assert.ok(isEntry(entry), `${file}: ${code} needs both wordings`);
  }
});

test('every area file gives at least one code', () => {
  assert.ok(FILES.length >= 20, `only ${FILES.length} area files found`);
  for (const { file, codes } of areas) assert.ok(codes.length > 0, `${file} gives no code`);
});

test('words.ts holds no entry of its own, and no area file reads from it', () => {
  const table = readFileSync(new URL('words.ts', SHARED), 'utf8');
  assert.doesNotMatch(table, /^\s+['"]?\w+['"]?\s*:\s*\{/m);
  assert.doesNotMatch(table, /\b(tech|plain):\s*\(/);
  for (const file of [...FILES, 'words-parts.ts']) {
    assert.doesNotMatch(readFileSync(new URL(file, SHARED), 'utf8'), /['"]\.\/words\.ts['"]/, `${file} imports words.ts`);
  }
});

test('a code of each area file gives both wordings', () => {
  for (const { file, codes } of areas) {
    const [code] = codes[0]!;
    const w = words(code);
    assert.equal(w.code, code);
    assert.ok(w.tech.trim().length > 0 && w.plain.trim().length > 0, `${file}: ${code}`);
    assert.notEqual(w.tech, code, `${file}: ${code} is not known to words()`);
  }
});
