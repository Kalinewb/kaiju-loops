// "Pick it on the screen" on a phone (Postel: accept every way of input): the panel covers the whole screen there, so while
// picking it shrinks to a strip at the bottom that leaves the page to be tapped. On a wide screen nothing changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, dialogs, find, fireWindow, mount, press, resize } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { FeedbackPanel } = await import('../web/src/app/FeedbackPanel.tsx');

const radio = (box: Node_, label: string) => find(box, (n) => n.nodeName === 'INPUT' && n.parentNode?.textContent?.startsWith(label) === true)!;
async function open(t: TestContext, width: number) {
  t.after(() => resize(1200));
  const page = () => createElement(Fragment, null,
    createElement('main', { id: 'main', tabIndex: -1 },
      createElement('section', { 'data-pick': 'the Ready column' }, createElement('button', { type: 'button' }, 'Card one'))),
    createElement(FeedbackPanel, { onClose: () => {} }));
  const m = await mount(t, page);
  await resize(width);
  await choose(radio(m.box, 'Something on the screen'));
  await choose(radio(m.box, 'Good'));
  return m;
}
const active = (m: { box: Node_ }) => (m.box.ownerDocument as any).activeElement as Node_ | null;
const docked = (m: { box: Node_ }) => 'data-docked' in dialogs(m.box)[0]!.attributes;
// The note is the one input that is not a radio; the label check below keeps "not there" from passing by accident.
const noteField = (box: Node_) => find(box, (n) => n.nodeName === 'INPUT' && n.parentNode?.textContent?.startsWith('Say more') === true)!;
const pickButton = (box: Node_) => byText(box, 'button', 'Pick it on the screen');
const startPicking = (m: { box: Node_ }) => press(pickButton(m.box));
/** Types into a field: its React handler is called as the browser would. */
async function type(n: Node_, value: string) {
  const key = Object.keys(n).find((k) => k.startsWith('__reactProps'))!;
  await act(async () => { (n as any).value = value; (n as any)[key].onChange({ target: n, currentTarget: n }); });
}
async function click(target: Node_) {
  await act(async () => { (document as any).fire('click', { target }); });
}
const KEYS = /Press Tab to move to what you mean, then Enter\. Escape stops picking\./;
const TAP = /Tap what you mean on the page\./;

test('on a phone the panel is full before picking and a strip with only the line and Cancel while picking', async (t) => {
  const m = await open(t, 390);
  assert.equal(docked(m), false);
  assert.ok(noteField(m.box));
  await startPicking(m);
  assert.equal(docked(m), true);
  assert.match(m.view(), TAP);
  assert.match(m.view(), /Tell the team/);
  assert.doesNotMatch(m.view(), KEYS);
  assert.ok(byText(m.box, 'button', 'Cancel picking'));
  assert.equal(byText(m.box, 'button', 'Send'), undefined);
  assert.equal(noteField(m.box), undefined);
  assert.doesNotMatch(m.view(), /Say more|Good: keep doing this|The last change/);
});

test('a tap on a card names its region and brings the full panel back with everything as it was', async (t) => {
  const m = await open(t, 390);
  await type(noteField(m.box), 'keep this');
  await startPicking(m);
  await click(byText(m.box, 'button', 'Card one')!);
  assert.equal(docked(m), false);
  assert.match(m.view(), /Picked: the Ready column/);
  assert.equal((radio(m.box, 'Good') as any).checked, true);
  assert.equal((noteField(m.box) as any).value, 'keep this');
  assert.ok(byText(m.box, 'button', 'Send'));
  assert.ok(active(m) === pickButton(m.box));
});

test('Cancel picking on a phone brings the full panel back with nothing picked', async (t) => {
  const m = await open(t, 390);
  await startPicking(m);
  await press(byText(m.box, 'button', 'Cancel picking'));
  assert.equal(docked(m), false);
  assert.match(m.view(), /Nothing picked yet\./);
  assert.ok(byText(m.box, 'button', 'Send'));
});

test('Escape on a phone brings the full panel back and puts the keyboard on the pick button', async (t) => {
  const m = await open(t, 390);
  await startPicking(m);
  await act(async () => { fireWindow('keydown', { key: 'Escape' }); });
  assert.equal(docked(m), false);
  assert.ok(byText(m.box, 'button', 'Send'));
  assert.ok(active(m) === pickButton(m.box));
});

test('on a wide screen the panel is never docked while picking and the line about keys stays', async (t) => {
  const m = await open(t, 1200);
  await startPicking(m);
  assert.equal(docked(m), false);
  assert.match(m.view(), KEYS);
  assert.doesNotMatch(m.view(), TAP);
  assert.ok(byText(m.box, 'button', 'Send'));
});
