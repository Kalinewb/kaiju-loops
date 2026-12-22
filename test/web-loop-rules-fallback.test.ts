// The last line of "Who gets what": Simple mode names no model, Advanced shows the full line of the design.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { createElement, mount } from './helpers/web-harness.ts';
import type { Mode } from '../shared/api.ts';

const { Rules } = await import('../web/src/screens/loop/Rules.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const ROWS = [
  { id: 'r1', labelPlain: 'Database changes → Engineer on Opus, then Database reviewer', labelTech: 'path:db/** → opus+reviewer' },
  { id: 'r2', labelPlain: 'Wording and spacing → Engineer on Haiku', labelTech: 'tag:copy → haiku' },
];
const SIMPLE = 'Everything else → the next free engineer';
const ADVANCED = 'Everything else → the next free engineer on Sonnet';
const CASES = [['with rules', ROWS], ['with no rules', []]] as const;

const choose = (mode: Mode) => act(async () => setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }));
const count = (text: string, part: string) => text.split(part).length - 1;

async function rules(t: TestContext, rows: readonly (typeof ROWS)[number][], mode: Mode) {
  const nothing = () => {};
  const m = await mount(t, () => createElement(Rules, { rows: [...rows], onRemove: nothing, onMove: nothing }), { me: null });
  await choose(mode);
  return m;
}
/** The section's text without the words of the rules it was given. */
const ownWords = (text: string) => ROWS.reduce((rest, row) => rest.replaceAll(row.labelPlain, ''), text);

for (const [name, rows] of CASES) {
  test(`Simple mode, ${name}: the line is there once and no model is named`, async (t) => {
    const m = await rules(t, rows, 'simple');
    assert.equal(count(m.view(), SIMPLE), 1);
    assert.doesNotMatch(ownWords(m.view()), /sonnet|opus|haiku/i);
  });

  test(`Advanced mode, ${name}: the full line of the design is there once`, async (t) => {
    const m = await rules(t, rows, 'advanced');
    assert.equal(count(m.view(), ADVANCED), 1);
  });

  test(`changing the mode while the section is open changes the line, ${name}`, async (t) => {
    const m = await rules(t, rows, 'simple');
    assert.equal(count(m.view(), ADVANCED), 0);
    await choose('advanced');
    assert.equal(count(m.view(), ADVANCED), 1);
    await choose('simple');
    assert.equal(count(m.view(), ADVANCED), 0);
    assert.equal(count(m.view(), SIMPLE), 1);
  });
}
