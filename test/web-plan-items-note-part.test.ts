// Plan: the note for an item that closed while it was changed also says which part was chosen, so "Close" loses nothing
// without a word.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { PlanItem, PlanItems as Answer } from '../shared/plan.ts';

const { PlanItems, usePlanItems } = await import('../web/src/screens/plan/PlanItems.tsx');
const { refreshAll } = await import('../web/src/lib/resource.ts');

const item = (id: string, text: string, more: Partial<PlanItem> = {}): PlanItem =>
  ({ id, projectId: 'p1', kind: 'part', text, askedBy: 'owner', slice: 1, state: 'open', dropSuggested: null, createdAt: 1, ...more });
const A = item('a', 'Sign in');
const B = item('b', 'Sign out');
const C = item('c', 'Reset the password', { slice: 2 });
const P = item('p', 'Never lose data', { kind: 'promise' });
const open: Answer = { items: [A, B, C, P], dropped: [] };
const without = (i: PlanItem): Answer => ({ items: open.items.filter((o) => o.id !== i.id), dropped: [{ ...i, state: 'dropped' }] });

const dropped = '"Sign in" was dropped while you were changing it. Open it again under "Dropped" to go on.';
const done = '"Sign in" was marked done while you were changing it, so it can no longer be changed.';
const gone = '"Sign in" is no longer in the plan.';

async function screen(t: TestContext, first: Answer = open) {
  let now = first;
  function Page() { return createElement(PlanItems, { read: usePlanItems('p1') }); }
  const m = await mount(t, () => createElement(Page));
  m.net.on('GET /api/projects/p1/plan-items', () => now);
  const later = async () => {
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    await m.settle();
  };
  /** The lists are read again, as after a change made elsewhere. */
  const reread = async (next: Answer) => { now = next; await act(async () => { refreshAll(); }); await later(); };
  await reread(first);
  const root = m.box as Node_;
  const all = (pick: (n: any) => boolean) => {
    const out: any[] = [];
    const walk = (n: any) => { if (pick(n)) out.push(n); for (const c of n.childNodes ?? []) walk(c); };
    walk(root);
    return out as Node_[];
  };
  const control = (words: string) => {
    const label = all((n) => n.nodeName === 'LABEL' && n.textContent === words)[0]!;
    return find(root, (n) => (n.nodeName === 'INPUT' || n.nodeName === 'SELECT') && n.attributes.id === (label.attributes.for ?? props(label).htmlFor))!;
  };
  const set = async (words: string, value: string) => { await act(async () => { props(control(words)).onChange({ target: { value } }); }); };
  const type = (value: string) => set('What it should say', value);
  const pick = (value: string) => set('Which part?', value);
  const change = async (text: string) => {
    await act(async () => { await press(find(root, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === `Change: ${text}`)!); });
    await later();
  };
  /** The lines of each note, in order. */
  const notes = () => all((n) => n.attributes?.role === 'status' && /while you were changing it|no longer in the plan/.test(n.textContent))
    .map((n) => [...(n as any).childNodes].map((c: any) => c.textContent as string));
  const options = () => all((n) => n.nodeName === 'OPTION').map((n) => n.textContent);
  return { reread, control, type, pick, change, notes, options };
}

const ways: [string, Answer, string][] = [
  ['dropped', without(A), dropped],
  ['done', { items: [{ ...A, state: 'done' }, B, C, P], dropped: [] }, done],
  ['gone', { items: [B, C, P], dropped: [] }, gone],
];
for (const [name, next, sentence] of ways) {
  test(`an item ${name}, with text and part changed, has the sentence, the part, then the text`, async (t) => {
    const m = await screen(t);
    await m.change('Sign in');
    await m.type('Sign in by mail');
    await m.pick('2');
    await m.reread(next);
    assert.deepEqual(m.notes(), [[sentence, 'Which part you chose: Part 2', 'What you wrote: Sign in by mail']]);
  });
}

test('with only the part changed, the note has the part and no "What you wrote"', async (t) => {
  const m = await screen(t);
  await m.change('Sign in');
  await m.pick('2');
  await m.reread(without(A));
  assert.deepEqual(m.notes(), [[dropped, 'Which part you chose: Part 2']]);
});

test('with only the text changed, the note has no line about the part', async (t) => {
  const m = await screen(t);
  await m.change('Sign in');
  await m.type('Sign in by mail');
  await m.reread(without(A));
  assert.deepEqual(m.notes(), [[dropped, 'What you wrote: Sign in by mail']]);
});

test('a new part is named as in the select', async (t) => {
  const m = await screen(t);
  await m.change('Sign in');
  assert.ok(m.options().includes('A new part (3)'));
  await m.pick('new');
  await m.reread(without(A));
  assert.deepEqual(m.notes(), [[dropped, 'Which part you chose: A new part (3)']]);
});

test('"The whole app" chosen for a promise is named so', async (t) => {
  const m = await screen(t);
  await m.change('Never lose data');
  await m.pick('whole');
  await m.reread(without(P));
  assert.deepEqual(m.notes(), [['"Never lose data" was dropped while you were changing it. Open it again under "Dropped" to go on.', 'Which part you chose: The whole app']]);
});

test('a chosen part that has no items any more is still named by its number', async (t) => {
  const m = await screen(t);
  await m.change('Sign in');
  await m.pick('2');
  await m.reread({ items: [B, P], dropped: [] });
  assert.deepEqual(m.notes(), [[gone, 'Which part you chose: Part 2']]);
});

test('a part chosen and put back again leaves no note', async (t) => {
  const m = await screen(t);
  await m.change('Sign in');
  await m.pick('2');
  await m.pick('1');
  await m.reread(without(A));
  assert.deepEqual(m.notes(), []);
});

test('opened again, the form has the chosen part, and the note is gone', async (t) => {
  const m = await screen(t);
  await m.change('Sign in');
  await m.pick('2');
  await m.reread(without(A));
  await m.reread(open);
  assert.deepEqual(m.notes(), []);
  assert.equal(String(props(m.control('Which part?')).value), '2');
  assert.equal(props(m.control('What it should say')).value, 'Sign in');
});

test('the options of the select read as before', async (t) => {
  const m = await screen(t);
  await m.change('Never lose data');
  assert.deepEqual(m.options(), ['The whole app', 'Part 1', 'Part 2', 'A new part (3)']);
});
