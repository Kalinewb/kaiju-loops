// Plan: the rows are kept by item. When a row above leaves or changes its place, the keyboard stays on the item it was on
// and an open form stays with its item.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { byText, createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { PlanItem, PlanItems as Answer } from '../shared/plan.ts';

const { PlanItems, usePlanItems } = await import('../web/src/screens/plan/PlanItems.tsx');
const { refreshAll } = await import('../web/src/lib/resource.ts');

const item = (id: string, text: string, more: Partial<PlanItem> = {}): PlanItem =>
  ({ id, projectId: 'p1', kind: 'part', text, askedBy: 'owner', slice: 1, state: 'open', dropSuggested: null, createdAt: 1, ...more });
const A = item('a', 'Sign in');
const B = item('b', 'Sign out');
const C = item('c', 'Reset the password');
const gone = (i: PlanItem): PlanItem => ({ ...i, state: 'dropped' });

/** As in a browser: what has the keyboard loses it to the page body when it leaves the page. The harness keeps it. */
function loseKeyboardWithNode(t: TestContext, doc: any) {
  let at: Node_ | null = doc.activeElement;
  Object.defineProperty(doc, 'activeElement', { configurable: true, get: () => (at?.isConnected ? at : doc.body), set: (n) => { at = n; } });
  t.after(() => Object.defineProperty(doc, 'activeElement', { configurable: true, writable: true, enumerable: true, value: null }));
}

async function screen(t: TestContext, first: Answer) {
  let now = first;
  function Page() { return createElement(PlanItems, { read: usePlanItems('p1') }); }
  const m = await mount(t, () => createElement(Page));
  const doc = m.box.ownerDocument as any;
  loseKeyboardWithNode(t, doc);
  m.net.on('GET /api/projects/p1/plan-items', () => now);
  const later = async () => {
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    await m.settle();
  };
  /** The lists are read again, as after a change made elsewhere. */
  const reread = async (next: Answer) => { now = next; await act(async () => { refreshAll(); }); await later(); };
  await reread(first);
  const root = m.box as Node_;
  const labelled = (label: string) => find(root, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label)!;
  const field = () => {
    const label = find(root, (n) => n.nodeName === 'LABEL' && n.textContent === 'What it should say')!;
    return find(root, (n) => n.nodeName === 'INPUT' && n.attributes.id === (label.attributes.for ?? props(label).htmlFor))!;
  };
  const focus = (n: Node_) => { (n as any).focus(); assert.ok(doc.activeElement === n); };
  const active = () => doc.activeElement as Node_;
  return { ...m, root, reread, labelled, field, focus, active, later };
}

const moves: [string, Answer][] = [
  ['has left', { items: [B, C], dropped: [gone(A)] }],
  ['moved to another part', { items: [B, C, { ...A, slice: 2 }], dropped: [] }],
];
for (const [name, next] of moves) {
  test(`the keyboard stays on "Change" of its item when the first item ${name}`, async (t) => {
    const m = await screen(t, { items: [A, B, C], dropped: [] });
    m.focus(m.labelled('Change: Reset the password'));
    await m.reread(next);
    assert.ok(m.active() === m.labelled('Change: Reset the password'));
  });
}

test('in "Dropped" the keyboard stays on its item when a row above it was brought back', async (t) => {
  const m = await screen(t, { items: [], dropped: [A, B, C].map(gone) });
  await act(async () => { await press(byText(m.root, 'button', 'Dropped (3)')); });
  await m.later();
  m.focus(m.labelled('Open again: Reset the password'));
  await m.reread({ items: [A], dropped: [B, C].map(gone) });
  assert.ok(m.active() === m.labelled('Open again: Reset the password'));
});

test('an open form stays with its item, with the typed text, when a row above it leaves', async (t) => {
  const m = await screen(t, { items: [A, B, C], dropped: [] });
  await act(async () => { await press(m.labelled('Change: Reset the password')); });
  await act(async () => { props(m.field()).onChange({ target: { value: 'Reset it by mail' } }); });
  const input = m.field();
  m.focus(input);
  await m.reread({ items: [B, C], dropped: [gone(A)] });
  assert.ok(m.field() === input);
  assert.ok(m.active() === input);
  assert.equal(props(input).value, 'Reset it by mail');
  assert.equal(m.labelled('Change: Reset the password').attributes['aria-expanded'], 'true');
});
