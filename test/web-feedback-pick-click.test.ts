// "Pick it on the screen" with the mouse (Postel: accept every way of input): a click on the page names the region that was
// clicked and ends picking, a click inside the panel is not a pick, and the click listener goes when picking ends.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, dialogs, find, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { FeedbackPanel } = await import('../web/src/app/FeedbackPanel.tsx');

async function open(t: TestContext) {
  const page = () => createElement(Fragment, null,
    createElement('main', { id: 'main', tabIndex: -1 },
      createElement('section', { 'data-pick': 'the Ready column' }, createElement('button', { type: 'button' }, 'Card one'))),
    createElement(FeedbackPanel, { onClose: () => {} }));
  const m = await mount(t, page);
  await choose(find(m.box, (n) => n.nodeName === 'INPUT' && n.parentNode?.textContent === 'Something on the screen'));
  await choose(find(m.box, (n) => n.nodeName === 'INPUT' && n.parentNode?.textContent?.startsWith('Good') === true));
  return m;
}
const active = (m: { box: Node_ }) => (m.box.ownerDocument as any).activeElement as Node_ | null;
/** A mouse click as the page's listeners get it; false when one of them took the click for itself. */
async function click(target: Node_) {
  let reached = true;
  await act(async () => { reached = (document as any).fire('click', { target }); });
  return reached;
}
const PICKING = /Press Tab to move to what you mean, then Enter\. Escape stops picking\./;

test('a click on a card names its region, ends picking and puts the keyboard back on the pick button', async (t) => {
  const m = await open(t);
  await press(byText(m.box, 'button', 'Pick it on the screen'));
  const card = byText(m.box, 'button', 'Card one')!;
  card.focus();
  assert.equal(await click(card), false, 'the click names the region and does not also press the card');
  assert.match(m.view(), /Picked: the Ready column/);
  assert.doesNotMatch(m.view(), PICKING);
  assert.ok(active(m) === byText(m.box, 'button', 'Pick it on the screen'));
});

test('a click inside the panel picks nothing and picking goes on', async (t) => {
  const m = await open(t);
  await press(byText(m.box, 'button', 'Pick it on the screen'));
  const inside = byText(dialogs(m.box)[0]!, 'button', 'Cancel picking')!;
  assert.equal(await click(inside), true, 'the panel keeps its own click');
  assert.match(m.view(), PICKING);
  assert.doesNotMatch(m.view(), /Picked:/);
});

test('a click outside every named region picks the page', async (t) => {
  const m = await open(t);
  await press(byText(m.box, 'button', 'Pick it on the screen'));
  await click(find(m.box, (n) => n.nodeName === 'MAIN')!);
  assert.match(m.view(), /Picked: the page/);
  assert.doesNotMatch(m.view(), PICKING);
});

test('once a region is picked, a later click changes nothing and is not taken', async (t) => {
  const m = await open(t);
  await press(byText(m.box, 'button', 'Pick it on the screen'));
  await click(byText(m.box, 'button', 'Card one')!);
  const after = m.view();
  assert.equal(await click(find(m.box, (n) => n.nodeName === 'MAIN')!), true, 'the listener is gone');
  assert.equal(m.view(), after);
});
