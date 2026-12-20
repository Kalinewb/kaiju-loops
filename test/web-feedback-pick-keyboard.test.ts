// "Pick it on the screen" with the keyboard: Tab is not held inside the panel while picking, Enter on a control in a region
// picks that region, and Escape only stops picking (the second Escape closes the panel).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, find, fireWindow, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { FeedbackPanel } = await import('../web/src/app/FeedbackPanel.tsx');

async function open(t: TestContext, onClose: () => void = () => {}) {
  const page = () => createElement(Fragment, null,
    createElement('main', { id: 'main', tabIndex: -1 },
      createElement('section', { 'data-pick': 'the Ready column' }, createElement('button', { type: 'button' }, 'Card one'))),
    createElement(FeedbackPanel, { onClose }));
  const m = await mount(t, page);
  await choose(find(m.box, (n) => n.nodeName === 'INPUT' && n.parentNode?.textContent === 'Something on the screen'));
  await choose(good(m));
  return m;
}
const good = (m: { box: Node_ }) => find(m.box, (n) => n.nodeName === 'INPUT' && n.parentNode?.textContent?.startsWith('Good') === true)!;
const key = (k: string, extra: Record<string, unknown> = {}) => act(async () => { fireWindow('keydown', { key: k, ...extra }); });
const active = (m: { box: Node_ }) => (m.box.ownerDocument as any).activeElement as Node_ | null;

test('while picking, Tab is not held inside the panel and the status line says how to pick', async (t) => {
  const m = await open(t);
  const pickButton = byText(m.box, 'button', 'Pick it on the screen')!;
  await press(pickButton);
  assert.match(m.view(), /Press Tab to move to what you mean, then Enter\. Escape stops picking\./);
  const card = byText(m.box, 'button', 'Card one')!;
  card.focus();
  let prevented = false;
  await act(async () => { fireWindow('keydown', { key: 'Tab', preventDefault() { prevented = true; } }); });
  assert.equal(prevented, false, 'Tab goes where the browser takes it');
  assert.ok(active(m) === card);
});

test('Enter on a card button picks its region and the keyboard goes back to the pick button', async (t) => {
  const m = await open(t);
  await press(byText(m.box, 'button', 'Pick it on the screen'));
  byText(m.box, 'button', 'Card one')!.focus();
  await key('Enter');
  assert.match(m.view(), /Picked: the Ready column/);
  assert.ok(active(m) === byText(m.box, 'button', 'Pick it on the screen'));
});

test('Escape while picking keeps the panel open and the verdict chosen; the second Escape closes it', async (t) => {
  let closed = 0;
  const m = await open(t, () => { closed++; });
  await press(byText(m.box, 'button', 'Pick it on the screen'));
  byText(m.box, 'button', 'Card one')!.focus();
  await key('Escape');
  assert.equal(closed, 0, 'the panel stays open');
  assert.match(m.view(), /Nothing picked yet\./);
  assert.ok((props(good(m)).checked === true) && good(m), 'Good is still chosen');
  assert.ok(active(m) === byText(m.box, 'button', 'Pick it on the screen'));
  await key('Escape');
  assert.equal(closed, 1);
});
