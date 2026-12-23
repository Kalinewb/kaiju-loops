import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { words } from '../shared/words.ts';
import { JOIN_CODE_MINUTES, JOIN_CODE_MS } from '../shared/machines.ts';
import { JOIN_CODE_MS as SERVER_JOIN_CODE_MS } from '../server/engine/machines.ts';

const RUN_OUT = 'This code has run out. Press Add a machine for a fresh one.';
const LIFETIME = 'The code works once and for 10 minutes. Press Add a machine again for a fresh one.';
const read = (p: string): string => readFileSync(new URL(p, import.meta.url), 'utf8');

test('both join-code codes have a tech and a plain wording that differ', () => {
  for (const code of ['machine_join_run_out', 'machine_join_lifetime']) {
    const w = words(code);
    assert.ok(w.tech.length > 0 && w.plain.length > 0, code);
    assert.notEqual(w.tech, w.plain, code);
  }
});

test('the plain texts are the sentences the screen always showed', () => {
  assert.equal(words('machine_join_run_out').plain, RUN_OUT);
  assert.equal(words('machine_join_lifetime').plain, LIFETIME);
  assert.equal(words('machine_join_note').plain, 'Run this on the computer you want to add. It works once, for 10 minutes.');
});

test('the minutes come from JOIN_CODE_MINUTES, which comes from JOIN_CODE_MS', () => {
  assert.equal(JOIN_CODE_MINUTES, JOIN_CODE_MS / 60_000);
  for (const code of ['machine_join_lifetime', 'machine_join_note']) {
    const w = words(code);
    assert.ok(w.plain.includes(`${JOIN_CODE_MINUTES} minutes`), code);
    assert.ok(w.tech.includes(`${JOIN_CODE_MINUTES} minutes`), code);
  }
  assert.ok(words('machine_join_run_out').tech.includes(`${JOIN_CODE_MINUTES}-minute`));
});

test('the server exports the same lifetime as the shared one', () => {
  assert.equal(SERVER_JOIN_CODE_MS, JOIN_CODE_MS);
});

test('the screen holds neither sentence, and words.ts has no ten-minutes literal', () => {
  const screen = read('../web/src/screens/loops/Machines.tsx');
  assert.ok(!screen.includes('has run out'));
  assert.ok(!screen.includes('works once and for'));
  assert.ok(screen.includes("words('machine_join_run_out')") && screen.includes("words('machine_join_lifetime')"));
  const w = read('../shared/words.ts');
  assert.ok(!w.includes('10 minutes'));
  assert.ok(!read('../shared/words-machines.ts').includes('10 minutes'));
});
