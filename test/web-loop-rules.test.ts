// "Who gets what": the rows it is given, what each button reports, and that nothing is asked first.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { createElement, dialogs, find, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { Mode } from '../shared/api.ts';

const { Rules } = await import('../web/src/screens/loop/Rules.tsx');

const ROWS = [
  { id: 'r1', labelPlain: 'Database changes → Engineer on Opus, then Database reviewer', labelTech: 'path:db/** → opus+reviewer' },
  { id: 'r2', labelPlain: 'A task that failed twice → Engineer on Opus', labelTech: 'attempts>=2 → opus' },
  { id: 'r3', labelPlain: 'Wording and spacing → Engineer on Haiku', labelTech: 'tag:copy → haiku' },
];
const FALLBACK = 'Everything else → the next free engineer on Sonnet';

async function rules(t: TestContext, rows = ROWS, mode: Mode = 'simple') {
  const calls: unknown[][] = [];
  const rec = (name: string) => (...a: unknown[]) => { calls.push([name, ...a]); };
  const m = await mount(t, () => createElement(Rules, { rows, onEdit: rec('edit'), onRemove: rec('remove'), onAdd: rec('add'), onMove: rec('move') }), { me: null });
  const { setMe } = await import('../web/src/lib/me.ts');
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }));
  return { ...m, calls };
}
const button = (box: Node_, label: string) => find(box, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label)!;
const buttons = (box: Node_) => (box.all() as Node_[]).filter((n) => n.nodeName === 'BUTTON');

test('heading, help line, rows in the given order with their plain words, then the fallback', async (t) => {
  const m = await rules(t);
  const v = m.view();
  assert.match(v, /^Who gets what/);
  assert.ok(v.includes('Rules the lead follows when it assigns work. First match wins.'));
  const at = ROWS.map((r) => v.indexOf(r.labelPlain));
  assert.ok(at.every((x) => x >= 0) && at[0] < at[1] && at[1] < at[2], 'in order');
  assert.ok(v.indexOf(FALLBACK) > at[2]);
  assert.ok(v.includes('Add a rule'));
});

test('Simple mode shows no technical label; Advanced does', async (t) => {
  const simple = await rules(t);
  for (const r of ROWS) assert.equal(simple.view().includes(r.labelTech), false);
  const adv = await rules(t, ROWS, 'advanced');
  for (const r of ROWS) assert.ok(adv.view().includes(r.labelTech));
});

test('Edit, Remove, move and Add report the right row; Remove asks nothing first', async (t) => {
  const m = await rules(t);
  await press(button(m.box, `Edit: ${ROWS[1].labelPlain}`));
  await press(button(m.box, `Remove: ${ROWS[2].labelPlain}`));
  await press(button(m.box, `Move up: ${ROWS[1].labelPlain}`));
  await press(button(m.box, `Move down: ${ROWS[1].labelPlain}`));
  await press(find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent === 'Add a rule'));
  assert.deepEqual(m.calls, [['edit', 'r2'], ['remove', 'r3'], ['move', 'r2', 0], ['move', 'r2', 2], ['add']]);
  assert.equal(dialogs(m.box).length, 0);
});

test('the first row cannot move up and the last cannot move down', async (t) => {
  const m = await rules(t);
  assert.ok('disabled' in button(m.box, `Move up: ${ROWS[0].labelPlain}`).attributes);
  assert.ok('disabled' in button(m.box, `Move down: ${ROWS[2].labelPlain}`).attributes);
});

test('with no rules only the fallback line shows, with no empty word', async (t) => {
  const m = await rules(t, []);
  assert.equal(m.view(), `Who gets whatRules the lead follows when it assigns work. First match wins.${FALLBACK}Add a rule`);
  assert.equal(m.view().split(FALLBACK).length, 2);
  assert.equal(/waiting|empty|no rules/i.test(m.view()), false);
});

test('every button is at least 44 px, with no raw colour', async (t) => {
  const m = await rules(t);
  assert.equal(buttons(m.box).length, 3 * 4 + 1);
  for (const b of buttons(m.box)) {
    assert.match(b.attributes.class, /\bmin-h-target\b/, b.textContent);
    assert.equal(/#[0-9a-f]{3,6}\b|rgb\(|\[#/i.test(b.attributes.class), false);
  }
});
