// Plan: a form whose item stops being open is not lost without a word. A note says what happened and keeps what was typed.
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
const C = item('c', 'Reset the password', { slice: 2 });
const gone = (i: PlanItem): PlanItem => ({ ...i, state: 'dropped' });
const done = (i: PlanItem): PlanItem => ({ ...i, state: 'done' });
const open: Answer = { items: [A, B, C], dropped: [] };

/** As in a browser: what has the keyboard loses it to the page body when it leaves the page. The harness keeps it. */
function loseKeyboardWithNode(t: TestContext, doc: any) {
  let at: Node_ | null = doc.activeElement;
  Object.defineProperty(doc, 'activeElement', { configurable: true, get: () => (at?.isConnected ? at : doc.body), set: (n) => { at = n; } });
  t.after(() => Object.defineProperty(doc, 'activeElement', { configurable: true, writable: true, enumerable: true, value: null }));
}

async function screen(t: TestContext, first: Answer) {
  let now: Answer | null = first;
  function Page() { return createElement(PlanItems, { read: usePlanItems('p1') }); }
  const m = await mount(t, () => createElement(Page));
  const doc = m.box.ownerDocument as any;
  loseKeyboardWithNode(t, doc);
  m.net.on('GET /api/projects/p1/plan-items', () => { if (!now) throw new Error('offline'); return now; });
  const later = async () => {
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    await m.settle();
  };
  /** The lists are read again, as after a change made elsewhere. `null`: the read fails. */
  const reread = async (next: Answer | null) => { now = next; await act(async () => { refreshAll(); }); await later(); };
  await reread(first);
  const root = m.box as Node_;
  const all = (pick: (n: any) => boolean) => {
    const out: any[] = [];
    const walk = (n: any) => { if (pick(n)) out.push(n); for (const c of n.childNodes ?? []) walk(c); };
    walk(root);
    return out as Node_[];
  };
  const labelled = (label: string) => find(root, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label)!;
  const fields = () => all((n) => n.nodeName === 'LABEL' && n.textContent === 'What it should say').map((label) =>
    find(root, (n) => n.nodeName === 'INPUT' && n.attributes.id === (label.attributes.for ?? props(label).htmlFor))!);
  const field = () => fields()[0]!;
  const notes = () => all((n) => n.attributes?.role === 'status' && n.textContent.includes('What you wrote: '));
  const click = async (n: Node_) => { await act(async () => { await press(n); }); await later(); };
  const type = async (value: string, at = field()) => { await act(async () => { props(at).onChange({ target: { value } }); }); };
  const focus = (n: Node_) => { (n as any).focus(); assert.ok(doc.activeElement === n); };
  const active = () => doc.activeElement as any;
  const heading = () => find(root, (n) => n.nodeName === 'H2')!;
  /** "Change" on the first item, with new text, and the keyboard in the field. */
  const reword = async (value = 'Sign in by mail') => {
    await click(labelled('Change: Sign in'));
    await type(value);
    focus(field());
  };
  return { ...m, root, all, reread, labelled, fields, field, notes, click, type, focus, active, heading, reword };
}

const ways: [string, Answer, string][] = [
  ['dropped', { items: [B, C], dropped: [gone(A)] }, '"Sign in" was dropped while you were changing it. Open it again under "Dropped" to go on.'],
  ['done', { items: [done(A), B, C], dropped: [] }, '"Sign in" was marked done while you were changing it, so it can no longer be changed.'],
  ['gone', { items: [B, C], dropped: [] }, '"Sign in" is no longer in the plan.'],
  ['done, as the last open item in a folded group', { items: [done(A)], dropped: [] }, '"Sign in" was marked done while you were changing it, so it can no longer be changed.'],
  ['gone, with nothing else in the plan', { items: [], dropped: [] }, '"Sign in" is no longer in the plan.'],
];
for (const [name, next, sentence] of ways) {
  test(`an item ${name} leaves a note with the typed text, and the keyboard is on it`, async (t) => {
    const m = await screen(t, open);
    await m.reword();
    await m.reread(next);
    assert.equal(m.fields().length, 0);
    assert.equal(m.notes().length, 1);
    assert.equal(m.notes()[0]!.textContent, `${sentence}What you wrote: Sign in by mail`);
    assert.ok(m.active() === m.notes()[0]!.parentNode);
  });
}

test('an item opened again shows its form with the typed text and the chosen part, and the note is gone', async (t) => {
  const m = await screen(t, open);
  await m.reword();
  const select = () => m.all((n) => n.nodeName === 'SELECT')[0]!;
  await act(async () => { props(select()).onChange({ target: { value: '2' } }); });
  const chosen = props(select()).value;
  await m.reread({ items: [B, C], dropped: [gone(A)] });
  await m.reread(open);
  assert.equal(m.notes().length, 0);
  assert.equal(props(m.field()).value, 'Sign in by mail');
  assert.equal(props(select()).value, chosen);
  assert.equal(String(chosen), '2');
});

test('"Close" removes the note and the text, and the keyboard goes to the heading', async (t) => {
  const m = await screen(t, open);
  await m.reword();
  await m.reread({ items: [B, C], dropped: [gone(A)] });
  const button = m.labelled('Close: Sign in');
  m.focus(button);
  await m.click(button);
  assert.equal(m.notes().length, 0);
  assert.ok(m.active() === m.heading());
  await m.reread(open);
  assert.equal(m.fields().length, 0);
});

test('an unchanged form goes without a note, to the heading, and does not come back', async (t) => {
  const m = await screen(t, open);
  await m.click(m.labelled('Change: Sign in'));
  m.focus(m.field());
  await m.reread({ items: [B, C], dropped: [gone(A)] });
  assert.equal(m.notes().length, 0);
  assert.ok(m.active() === m.heading());
  await m.reread(open);
  assert.equal(m.fields().length, 0);
});

test('a keyboard on another row\'s button stays there', async (t) => {
  const m = await screen(t, open);
  await m.reword();
  m.focus(m.labelled('Change: Reset the password'));
  await m.reread({ items: [done(A), B, C], dropped: [] });
  assert.equal(m.notes().length, 1);
  assert.ok(m.active() === m.labelled('Change: Reset the password'));
});

test('"Change" on another item leaves the note, and both texts are kept', async (t) => {
  const m = await screen(t, open);
  await m.reword();
  await m.reread({ items: [B, C], dropped: [gone(A)] });
  await m.click(m.labelled('Change: Sign out'));
  await m.type('Sign out everywhere');
  assert.equal(m.notes().length, 1);
  assert.ok(m.notes()[0]!.textContent.endsWith('What you wrote: Sign in by mail'));
  assert.equal(props(m.field()).value, 'Sign out everywhere');
  await m.reread(open);
  assert.equal(m.notes().length, 0);
  assert.deepEqual(m.fields().map((n) => props(n).value), ['Sign in by mail', 'Sign out everywhere']);
});

test('a failed read changes nothing', async (t) => {
  const m = await screen(t, open);
  await m.reword();
  const input = m.field();
  await m.reread(null);
  assert.ok(byText(m.root, 'button', 'Load again'));
  assert.equal(m.notes().length, 0);
  assert.ok(m.field() === input);
  assert.ok(m.active() === input);
  assert.equal(props(input).value, 'Sign in by mail');
});

test('typed markup is shown as those characters, and no dialog opens', async (t) => {
  const m = await screen(t, open);
  await m.reword('<b>bold</b> <img src=x>');
  await m.reread({ items: [B, C], dropped: [] });
  assert.ok(m.notes()[0]!.textContent.endsWith('What you wrote: <b>bold</b> <img src=x>'));
  assert.equal(m.all((n) => ['B', 'IMG', 'DIALOG'].includes(n.nodeName) || n.attributes?.role === 'dialog').length, 0);
});
