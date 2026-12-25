// Plan: "Change" never throws away what was typed in another item's form, and a refused "Save" does not lose the keyboard.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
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
const note = { code: 'plan_item_changed', tech: 'plan item changed (tech)', plain: 'The plan is changed.' };

/** As in a browser: what has the keyboard loses it to the page body when it leaves the page. The harness keeps it. */
function loseKeyboardWithNode(t: TestContext, doc: any) {
  let at: Node_ | null = doc.activeElement;
  Object.defineProperty(doc, 'activeElement', { configurable: true, get: () => (at?.isConnected ? at : doc.body), set: (n) => { at = n; } });
  t.after(() => Object.defineProperty(doc, 'activeElement', { configurable: true, writable: true, enumerable: true, value: null }));
}

async function screen(t: TestContext, first: Answer = open) {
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
  const all = (pick: (n: any) => boolean, from: any = root) => {
    const out: any[] = [];
    const walk = (n: any) => { if (pick(n)) out.push(n); for (const c of n.childNodes ?? []) walk(c); };
    walk(from);
    return out as Node_[];
  };
  const labelled = (label: string) => find(root, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label)!;
  /** The names of the open forms, as a screen reader hears them. */
  const forms = () => all((n) => n.nodeName === 'FORM' && String(n.attributes['aria-label']).startsWith('Rewording: ')).map((n: any) => n.attributes['aria-label'] as string);
  const form = (text: string) => find(root, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === `Rewording: ${text}`)!;
  const control = (text: string, label: string) => {
    const l = find(form(text), (n) => n.nodeName === 'LABEL' && n.textContent === label)!;
    return find(form(text), (n) => (n.nodeName === 'INPUT' || n.nodeName === 'SELECT') && n.attributes.id === (l.attributes.for ?? props(l).htmlFor))!;
  };
  const value = (text: string, label = 'What it should say') => String(props(control(text, label)).value);
  const set = async (text: string, to: string, label = 'What it should say') => { await act(async () => { props(control(text, label)).onChange({ target: { value: to } }); }); };
  const click = async (n: Node_) => { await act(async () => { await press(n); }); await later(); };
  const change = (text: string) => click(labelled(`Change: ${text}`));
  const button = (text: string, words: string) => find(form(text), (n) => n.nodeName === 'BUTTON' && n.textContent === words)!;
  const focus = (n: Node_) => { (n as any).focus(); assert.ok(doc.activeElement === n); };
  const active = () => doc.activeElement as any;
  const heading = () => find(root, (n) => n.nodeName === 'H2')!;
  const notes = () => all((n) => n.attributes?.role === 'status' && n.textContent.includes('What you wrote: '));
  const sent = () => m.net.sent.filter((s) => s.method !== 'GET').map((s) => [s.method, s.path, s.body]);
  /** "Save" in this form. A real page drops the keyboard when the button is switched off; the fake one has to be told. */
  const save = async (text: string) => {
    const f = form(text);
    focus(button(text, 'Save'));
    await act(async () => { props(f).onSubmit({ preventDefault() {}, currentTarget: f }); doc.activeElement = null; });
    await later();
  };
  return { ...m, doc, all, reread, later, labelled, forms, form, value, set, change, click, button, focus, active, heading, notes, sent, save };
}

test('"Change" on another item keeps the form with typed text, and the one with another part', async (t) => {
  const m = await screen(t);
  await m.change('Sign in');
  await m.set('Sign in', 'Sign in by mail');
  await m.change('Sign out');
  assert.deepEqual(m.forms(), ['Rewording: Sign in', 'Rewording: Sign out']);
  assert.equal(m.value('Sign in'), 'Sign in by mail');
  await m.set('Sign out', '2', 'Which part?');
  await m.change('Reset the password');
  assert.deepEqual(m.forms(), ['Rewording: Sign in', 'Rewording: Sign out', 'Rewording: Reset the password']);
  assert.equal(m.value('Sign in'), 'Sign in by mail');
  assert.equal(m.value('Sign out', 'Which part?'), '2');
});

test('a form with nothing changed closes when another opens', async (t) => {
  const m = await screen(t);
  await m.change('Sign in');
  await m.change('Sign out');
  assert.deepEqual(m.forms(), ['Rewording: Sign out']);
});

test('"Change" on the row whose form is open keeps the typed text', async (t) => {
  const m = await screen(t);
  await m.change('Sign in');
  await m.set('Sign in', 'Sign in by mail');
  await m.change('Sign in');
  assert.deepEqual(m.forms(), ['Rewording: Sign in']);
  assert.equal(m.value('Sign in'), 'Sign in by mail');
});

test('"Save" sends one item only and leaves the other form, and "Cancel" closes only its own', async (t) => {
  const m = await screen(t);
  m.net.on('PATCH /api/plan-items/a', () => ({ changeId: 'c1', note }));
  await m.change('Sign in');
  await m.set('Sign in', 'Sign in by mail');
  await m.change('Sign out');
  await m.set('Sign out', 'Sign out everywhere');
  await m.save('Sign in');
  assert.deepEqual(m.sent(), [['PATCH', '/api/plan-items/a', { text: 'Sign in by mail' }]]);
  assert.deepEqual(m.forms(), ['Rewording: Sign out']);
  assert.equal(m.value('Sign out'), 'Sign out everywhere');
  await m.change('Reset the password');
  await m.set('Reset the password', 'Forgot the password');
  await m.click(m.button('Sign out', 'Cancel'));
  assert.deepEqual(m.forms(), ['Rewording: Reset the password']);
  assert.equal(m.value('Reset the password'), 'Forgot the password');
});

test('an item opened again and another open form both keep their texts when a third opens', async (t) => {
  const m = await screen(t);
  await m.change('Sign in');
  await m.set('Sign in', 'Sign in by mail');
  await m.reread({ items: [B, C], dropped: [gone(A)] });
  await m.change('Sign out');
  await m.set('Sign out', 'Sign out everywhere');
  await m.reread(open);
  await m.change('Reset the password');
  assert.deepEqual(m.forms(), ['Rewording: Sign in', 'Rewording: Sign out', 'Rewording: Reset the password']);
  assert.equal(m.value('Sign in'), 'Sign in by mail');
  assert.equal(m.value('Sign out'), 'Sign out everywhere');
});

const ways: [string, Answer][] = [
  ['dropped', { items: [B, C], dropped: [gone(A)] }],
  ['done', { items: [done(A), B, C], dropped: [] }],
  ['gone', { items: [B, C], dropped: [] }],
];
for (const [name, next] of ways) {
  for (const elsewhere of [false, true]) {
    test(`a refused "Save" of an item ${name} meanwhile ${elsewhere ? 'leaves a keyboard put elsewhere' : 'gives the keyboard to the note'}`, async (t) => {
      const m = await screen(t);
      let refuse!: () => void;
      const held = new Promise<void>((r) => { refuse = r; });
      m.net.on('PATCH /api/plan-items/a', async () => { await held; return json(409, { error: 'refused (tech)', code: 'refused' }); });
      await m.change('Sign in');
      await m.set('Sign in', 'Sign in by mail');
      const f = m.form('Sign in');
      m.focus(m.button('Sign in', 'Save'));
      await act(async () => { props(f).onSubmit({ preventDefault() {}, currentTarget: f }); m.doc.activeElement = null; });
      // Not `reread`: that waits for the held request too.
      m.net.on('GET /api/projects/p1/plan-items', () => next);
      await act(async () => { refreshAll(); await new Promise((r) => setTimeout(r, 100)); });
      assert.equal(m.notes().length, 1);
      const other = m.labelled('Change: Reset the password');
      // The other buttons are switched off while the change is saved, so this stands for any place the owner chose.
      if (elsewhere) m.focus(other);
      await act(async () => { refuse(); });
      await m.later();
      assert.ok(m.active() === (elsewhere ? other : m.notes()[0]!.parentNode));
    });
  }
}

test('a refused "Save" of an item that is still open gives the keyboard to its "Save"', async (t) => {
  const m = await screen(t);
  m.net.on('PATCH /api/plan-items/a', () => json(409, { error: 'refused (tech)', code: 'refused' }));
  await m.change('Sign in');
  await m.set('Sign in', 'Sign in by mail');
  await m.change('Sign out');
  await m.set('Sign out', 'Sign out everywhere');
  await m.save('Sign in');
  assert.ok(m.active() === m.button('Sign in', 'Save'));
  assert.equal(m.value('Sign in'), 'Sign in by mail');
  assert.equal(m.value('Sign out'), 'Sign out everywhere');
});

test('each open form has its own name, and no dialog opens', async (t) => {
  const m = await screen(t);
  await m.change('Sign in');
  await m.set('Sign in', '<b>bold</b>');
  await m.change('Sign out');
  assert.deepEqual(m.forms(), ['Rewording: Sign in', 'Rewording: Sign out']);
  assert.equal(m.all((n) => n.nodeName === 'DIALOG' || n.attributes?.role === 'dialog').length, 0);
});
