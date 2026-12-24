import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readSetupSuggestions } from '../server/engine/roles/setup.ts';
import type { SetupRefusalCode } from '../server/engine/roles/setup.ts';
import { words } from '../shared/words.ts';

const good = {
  tools: 'TypeScript', how_to_test: 'Run the tests.', release: 'Built.', activity: 'Busy.',
  checks: [{ cmd: 'npm test', expect: 'exit0' }], stage: 'development', sensitive_areas: ['migrations'],
};
const BAD: Record<SetupRefusalCode, unknown> = {
  read_unreadable: 'not an object',
  read_text: { ...good, tools: 'two\nlines' },
  read_checks: { ...good, checks: [] },
  read_stage: { ...good, stage: 'finished' },
  read_areas: { ...good, sensitive_areas: ['../outside'] },
  read_install: { ...good, install: 'npm ci\nrm x' },
  read_team: { ...good, stage_why: 'It is young.', preset: 'nobody' },
};

for (const code of Object.keys(BAD) as SetupRefusalCode[]) {
  test(`${code} has both wordings and the reader uses the plain one`, () => {
    const w = words(code);
    assert.ok(w.tech.trim() !== '' && w.plain.trim() !== '');
    assert.notEqual(w.tech, w.plain);
    const r = readSetupSuggestions(BAD[code]);
    assert.equal(r.ok, false);
    if (!r.ok) { assert.equal(r.code, code); assert.equal(r.why, w.plain); }
  });
}

test('setup.ts holds no sentence of its own', () => {
  const src = readFileSync(new URL('../server/engine/roles/setup.ts', import.meta.url), 'utf8');
  assert.equal(src.includes('so nothing was filled in'), false);
});
