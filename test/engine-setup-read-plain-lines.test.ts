import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_LINE, READ_SCHEMA, buildReadPrompt, readSetupSuggestions } from '../server/engine/roles/setup.ts';

const PLAIN = 'in plain words, without commands or file names';
const description = (key: string) => (READ_SCHEMA.properties as Record<string, { description: string }>)[key].description;

test('how it is tested, released, how active it is and why are asked for in plain words', () => {
  for (const k of ['how_to_test', 'release', 'activity', 'stage_why']) {
    assert.ok(description(k).includes(PLAIN), k);
    assert.ok(description(k).includes(`One line, at most ${MAX_LINE} characters.`), k);
  }
});

test('the language and tools are still asked for by name', () => {
  assert.ok(!description('tools').includes('plain words'));
  assert.ok(!description('tools').includes('without commands'));
});

test('the prompt asks the same for the three lines, with file names given and without', () => {
  for (const p of [buildReadPrompt({ name: 'recipes' }), buildReadPrompt({ name: 'recipes', files: ['package.json'] })]) {
    assert.match(p, /how it is tested, how it is released and how active it is, each on one line\./);
    assert.ok(p.includes(`Write the last three ${PLAIN}.`), p);
  }
});

test('the prompt still asks for the commands, as checks and as the install command', () => {
  const p = buildReadPrompt({ name: 'recipes' });
  assert.ok(p.includes('The commands themselves still go in the checks and in install.'));
  assert.match(p, /checks: a command and what it must show/);
  assert.match(p, /As install, give the one command that installs/);
});

test('an answer with a command in one of these lines is still read as it is', () => {
  const how = 'npm run test:unit, see vitest.config.ts';
  const r = readSetupSuggestions({
    tools: 'TypeScript', how_to_test: how, release: 'By hand.', activity: 'Daily.',
    checks: [{ cmd: 'npm test', expect: 'exit0' }], stage: 'development', sensitive_areas: [],
  });
  assert.ok(r.ok);
  assert.equal(r.how_to_test, how);
});
