// The dialog layer stack (web/src/lib/layers.ts) and the panel keyboard rules (web/src/lib/panel.ts), tested directly
// with small fake elements. Layers keep module state, so every test closes what it opens.
import test from 'node:test';
import assert from 'node:assert/strict';
import { backCloses, holdBack, isOnTop, layerHolding, openLayer, returnTarget, takeBack, topLayer } from '../web/src/lib/layers.ts';
import { closesPanel, keepTabInside } from '../web/src/lib/panel.ts';

/** A fake dialog element: holds the given controls, records its z-index. */
function dialog(...inside: unknown[]) {
  return { contains: (el: unknown) => inside.includes(el), style: { zIndex: '' } };
}
/** A fake control. */
function control(connected = true) {
  return { isConnected: connected, focused: 0, focus() { this.focused++; } };
}

test('openLayer raises each new dialog one above the last, from 50', () => {
  const a = dialog(), b = dialog(), c = dialog();
  const closeA = openLayer(a), closeB = openLayer(b), closeC = openLayer(c);
  assert.deepEqual([a.style.zIndex, b.style.zIndex, c.style.zIndex], ['50', '51', '52']);
  closeC(); closeB(); closeA();
  const again = dialog();
  const closeAgain = openLayer(again);
  assert.equal(again.style.zIndex, '50', 'an empty stack starts at 50 again');
  closeAgain();
});

test('openLayer stops raising at 59', () => {
  const els = Array.from({ length: 14 }, () => dialog());
  const closers = els.map((el) => openLayer(el));
  assert.equal(els[0].style.zIndex, '50');
  assert.equal(els[9].style.zIndex, '59');
  assert.equal(els[13].style.zIndex, '59');
  closers.reverse().forEach((close) => close());
  assert.equal(topLayer(), null);
});

test('openLayer raises the separate element when one is given', () => {
  const el = dialog(), wrapper = dialog();
  const close = openLayer(el, null, wrapper);
  assert.equal(wrapper.style.zIndex, '50');
  assert.equal(el.style.zIndex, '');
  close();
});

test('the close function is idempotent', () => {
  const a = dialog(), b = dialog();
  const closeA = openLayer(a), closeB = openLayer(b);
  closeB();
  closeB(); // a second call must not remove anything else
  assert.equal(topLayer(), a);
  closeA();
  closeA();
  assert.equal(topLayer(), null);
});

test('topLayer and isOnTop follow open and close', () => {
  assert.equal(topLayer(), null);
  assert.equal(isOnTop(null), false);
  const a = dialog(), b = dialog();
  const closeA = openLayer(a);
  assert.equal(topLayer(), a);
  assert.equal(isOnTop(a), true);
  const closeB = openLayer(b);
  assert.equal(topLayer(), b);
  assert.equal(isOnTop(a), false);
  assert.equal(isOnTop(b), true);
  closeB();
  assert.equal(topLayer(), a);
  assert.equal(isOnTop(a), true);
  closeA();
  assert.equal(topLayer(), null);
  assert.equal(isOnTop(a), false);
});

test('layerHolding finds open dialogs, the latest first, and ones that just closed', () => {
  const x = control(), y = control();
  const outer = dialog(x, y), inner = dialog(y);
  assert.equal(layerHolding(x), null);
  assert.equal(layerHolding(null), null);
  const closeOuter = openLayer(outer), closeInner = openLayer(inner);
  assert.equal(layerHolding(x)?.el, outer);
  assert.equal(layerHolding(y)?.el, inner, 'the most recently opened dialog wins');
  closeInner();
  assert.equal(layerHolding(y)?.el, outer);
  closeOuter();
  assert.equal(layerHolding(x)?.el, outer, 'a dialog that has just closed is still found');
});

test('the closed list keeps at most 16 dialogs', () => {
  const marks = Array.from({ length: 17 }, () => control());
  for (const mark of marks) openLayer(dialog(mark))();
  assert.equal(layerHolding(marks[0]), null, 'the oldest was dropped');
  assert.notEqual(layerHolding(marks[1]), null);
  assert.notEqual(layerHolding(marks[16]), null);
});

test('a layer records the dialog that held the control it opened from', () => {
  const start = control(), inFirst = control();
  const first = dialog(inFirst);
  const closeFirst = openLayer(first, start);
  const closeSecond = openLayer(dialog(), inFirst);
  const second = layerHolding(inFirst);
  assert.equal(second?.el, first);
  closeSecond(); closeFirst();
});

test('returnTarget goes to before, else to where the holding dialog started, else null', () => {
  const start = control(), inFirst = control();
  const first = dialog(inFirst);
  const closeFirst = openLayer(first, start);
  const from = layerHolding(inFirst);
  const closeSecond = openLayer(dialog(), inFirst);

  assert.equal(returnTarget(inFirst, from), inFirst, 'before while it is connected');
  inFirst.isConnected = false;
  assert.equal(returnTarget(inFirst, from), start, 'else the control the holding dialog started on');
  start.isConnected = false;
  assert.equal(returnTarget(inFirst, from), null, 'else nothing');
  start.isConnected = true;
  assert.equal(returnTarget(null, from), start);
  assert.equal(returnTarget(null, null), null);
  assert.equal(returnTarget(control(false), null), null);
  closeSecond(); closeFirst();
});

test('returnTarget follows the chain of dialogs back', () => {
  const origin = control(), inA = control(), inB = control();
  const closeA = openLayer(dialog(inA), origin);
  const closeB = openLayer(dialog(inB), inA);
  const closeC = openLayer(dialog(), inB);
  const from = layerHolding(inB);
  inA.isConnected = false; inB.isConnected = false;
  assert.equal(returnTarget(inB, from), origin);
  closeC(); closeB(); closeA();
});

test('Back closes the top dialog only when that dialog registered a close', () => {
  const a = dialog(), b = dialog();
  let closedA = 0;
  const closeA = openLayer(a);
  const stopA = backCloses(a, () => { closedA++; });
  assert.equal(holdBack(false), false, 'not a Back press');
  assert.equal(takeBack(), null);
  assert.equal(holdBack(true), true);
  takeBack()?.();
  assert.equal(closedA, 1);

  const closeB = openLayer(b); // b registered nothing
  assert.equal(holdBack(true), false, 'the top dialog has no close, so the page moves');
  assert.equal(takeBack(), null);
  closeB();

  assert.equal(holdBack(true), true);
  stopA();
  assert.equal(holdBack(true), false, 'stopped');
  closeA();
  assert.equal(holdBack(true), false, 'no dialog open');
});

test('takeBack gives the close once', () => {
  const a = dialog();
  const closeA = openLayer(a);
  const stop = backCloses(a, () => {});
  assert.equal(holdBack(true), true);
  assert.equal(typeof takeBack(), 'function');
  assert.equal(takeBack(), null);
  assert.equal(holdBack(true), true);
  assert.equal(holdBack(false), false, 'a later move clears what was held');
  assert.equal(takeBack(), null);
  stop(); closeA();
});

test('closesPanel: Escape only, not repeating, not composing, not under another modal', () => {
  const panel = {}, other = {};
  assert.equal(closesPanel({ key: 'Escape' }, panel, [panel]), true);
  assert.equal(closesPanel({ key: 'Escape' }, panel, []), true);
  assert.equal(closesPanel({ key: 'Enter' }, panel, [panel]), false);
  assert.equal(closesPanel({ key: 'Escape', repeat: true }, panel, [panel]), false);
  assert.equal(closesPanel({ key: 'Escape', isComposing: true }, panel, [panel]), false);
  assert.equal(closesPanel({ key: 'Escape' }, panel, [panel, other]), false, 'another modal takes the key');
  assert.equal(closesPanel({ key: 'Escape' }, panel, new Set([other])), false);
});

test('keepTabInside keeps the keyboard in the list', () => {
  const [a, b, c] = [control(), control(), control()];
  const tab = { key: 'Tab', shiftKey: false }, back = { key: 'Tab', shiftKey: true };
  assert.equal(keepTabInside(tab, [], a), null, 'empty list');
  assert.equal(keepTabInside(tab, [a, b, c], control()), a, 'focus outside goes to first');
  assert.equal(keepTabInside(back, [a, b, c], null), a, 'focus outside with Shift goes to first');
  assert.equal(keepTabInside(tab, [a, b, c], c), a, 'Tab on the last goes to first');
  assert.equal(keepTabInside(back, [a, b, c], a), c, 'Shift+Tab on the first goes to last');
  assert.equal(keepTabInside(tab, [a, b, c], a), null);
  assert.equal(keepTabInside(tab, [a, b, c], b), null);
  assert.equal(keepTabInside(back, [a, b, c], b), null);
  assert.equal(keepTabInside(back, [a, b, c], c), null);
  assert.equal(keepTabInside({ key: 'a', shiftKey: false }, [a, b], c), null, 'other keys are left alone');
  assert.equal(keepTabInside(tab, [a], a), a, 'one control keeps Tab on itself');
  assert.equal(keepTabInside(back, [a], a), a);
});
