// Plan: a rewording that was not saved is still there after leaving the screen, choosing another project or loading the page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useEffect, useState } from 'react';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press, props, store } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { PlanItem, PlanItems as Answer } from '../shared/plan.ts';

const { PlanScreen } = await import('../web/src/screens/plan/PlanScreen.tsx');
const { refreshAll, clearResources } = await import('../web/src/lib/resource.ts');
const { setScope } = await import('../web/src/lib/scope.ts');

const KEY = 'vibmngr-draft-plan-items-p1';
const item = (id: string, text: string, more: Partial<PlanItem> = {}): PlanItem =>
  ({ id, projectId: 'p1', kind: 'part', text, askedBy: 'owner', slice: 1, state: 'open', dropSuggested: null, createdAt: 1, ...more });
const A = item('a', 'Sign in');
const B = item('b', 'Sign out');
const C = item('c', 'Reset the password', { slice: 2 });
const open: Answer = { items: [A, B, C], dropped: [] };
const other: Answer = { items: [item('z', 'Send mail', { projectId: 'p2' })], dropped: [] };
const note = { code: 'plan_item_changed', tech: 'plan item changed (tech)', plain: 'The plan is changed.' };

/** The real Plan screen inside a box that can take it away and bring it back. */
let take: (there: boolean) => void = () => {};
function App() {
  const [there, setThere] = useState(true);
  useEffect(() => { take = setThere; }, []);
  return there ? createElement(PlanScreen) : createElement('p', null, 'Another screen');
}

async function screen(t: TestContext, saved: Record<string, string> = {}) {
  let now = open;
  setScope('p1');
  const m = await mount(t, () => createElement(App), { saved: { 'vibmngr-project': 'p1', ...saved } });
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p1', values: { name: 'Notch' } }, { id: 'p2', values: { name: 'Planner' } }] }));
  m.net.on('GET /api/projects/p1/plan-items', () => now);
  m.net.on('GET /api/projects/p2/plan-items', () => other);
  for (const q of ['', '?project=p1', '?project=p2']) {
    m.net.on(`GET /api/plan${q}`, () => ({ goals: [], ideas: [], projects: [{ id: 'p1', name: 'Notch' }, { id: 'p2', name: 'Planner' }] }));
    m.net.on(`GET /api/queue${q}`, () => ({ tasks: [] }));
  }
  const pause = () => act(async () => { await new Promise((r) => setTimeout(r, 100)); });
  // While an answer is held back the page never settles, so then a pause is all there is.
  let holding = false;
  const later = async () => {
    await pause();
    if (!holding) await m.settle();
  };
  const reread = async (next: Answer = now) => { now = next; await act(async () => { refreshAll(); }); await later(); };
  await reread();
  const root = m.box as Node_;
  const all = (pick: (n: any) => boolean) => (root.all() as Node_[]).filter(pick);
  const forms = () => all((n) => n.nodeName === 'FORM' && String(n.attributes['aria-label']).startsWith('Rewording: ')).map((n) => String(n.attributes['aria-label']).slice(11));
  const form = (text: string) => find(root, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === `Rewording: ${text}`)!;
  const control = (text: string, label: string) => {
    const l = find(form(text), (n) => n.nodeName === 'LABEL' && n.textContent === label)!;
    return find(form(text), (n) => (n.nodeName === 'INPUT' || n.nodeName === 'SELECT') && n.attributes.id === (l.attributes.for ?? props(l).htmlFor))!;
  };
  const value = (text: string, label = 'What it should say') => String(props(control(text, label)).value);
  const set = async (text: string, to: string, label = 'What it should say') => { await act(async () => { props(control(text, label)).onChange({ target: { value: to } }); }); };
  const click = async (n: Node_) => { await act(async () => { await press(n); }); await later(); };
  const labelled = (label: string) => find(root, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label)!;
  const change = (text: string) => click(labelled(`Change: ${text}`));
  const cancel = (text: string) => click(byText(form(text), 'button', 'Cancel')!);
  const leave = async () => { await act(async () => take(false)); await later(); assert.deepEqual(forms(), []); };
  const back = async () => { await act(async () => take(true)); await later(); };
  const leaveAndReturn = async () => { await leave(); await back(); };
  /** As a page loaded again: nothing is held but what the device kept. */
  const reload = async () => { await leave(); clearResources(); await back(); await reread(); };
  const choose = async (id: string) => { await act(async () => setScope(id)); await later(); await reread(); };
  const send = async (text: string) => {
    const f = form(text);
    await act(async () => { props(f).onSubmit({ preventDefault() {}, currentTarget: f }); });
  };
  /** A change to item `a` whose answer waits until it is let through. */
  const hold = (answer: () => Response | object) => {
    let go!: () => void;
    const held = new Promise<void>((r) => { go = r; });
    holding = true;
    m.net.on('PATCH /api/plan-items/a', async () => { await held; return answer(); });
    return async () => { holding = false; await act(async () => { go(); }); await later(); };
  };
  const notes = () => all((n) => n.attributes.role === 'status' && n.textContent.includes('What you wrote: ')).map((n) => n.textContent);
  const focused = () => (document as unknown as { activeElement: unknown }).activeElement;
  return { ...m, all, reread, forms, value, set, change, cancel, click, labelled, leave, back, leaveAndReturn, reload, choose, send, hold, notes, focused };
}

/** Two forms with something changed: a text in one, a part in the other. */
async function twoChanged(t: TestContext) {
  const m = await screen(t);
  await m.change('Sign in');
  await m.set('Sign in', 'Sign in by mail');
  await m.change('Sign out');
  await m.set('Sign out', '2', 'Which part?');
  return m;
}
function assertBoth(m: Awaited<ReturnType<typeof screen>>) {
  assert.deepEqual(m.forms(), ['Sign in', 'Sign out']);
  assert.equal(m.value('Sign in'), 'Sign in by mail');
  assert.equal(m.value('Sign in', 'Which part?'), '1');
  assert.equal(m.value('Sign out'), 'Sign out');
  assert.equal(m.value('Sign out', 'Which part?'), '2');
}

test('a changed text and a changed part are back after leaving and returning', async (t) => {
  const m = await twoChanged(t);
  await m.leaveAndReturn();
  assertBoth(m);
});

test('the same after the page is drawn again from what the device kept', async (t) => {
  const m = await twoChanged(t);
  await m.reload();
  assertBoth(m);
});

test('another project shows none of them, and the first one shows them again', async (t) => {
  const m = await twoChanged(t);
  await m.choose('p2');
  assert.deepEqual(m.forms(), []);
  assert.deepEqual(m.notes(), []);
  await m.choose('p1');
  assertBoth(m);
});

test('after "Cancel" one form does not come back and the other does', async (t) => {
  const m = await twoChanged(t);
  await m.cancel('Sign in');
  await m.leaveAndReturn();
  assert.deepEqual(m.forms(), ['Sign out']);
  await m.cancel('Sign out');
  assert.equal(store.has(KEY), false);
});

test('after "Close" the note does not come back and another form does', async (t) => {
  const m = await twoChanged(t);
  await m.reread({ items: [B, C], dropped: [{ ...A, state: 'dropped' }] });
  await m.click(m.labelled('Close: Sign in'));
  await m.leaveAndReturn();
  await m.reread(open);
  assert.deepEqual(m.forms(), ['Sign out']);
});

test('after a good save one form does not come back and the other does', async (t) => {
  const m = await twoChanged(t);
  m.net.on('PATCH /api/plan-items/a', () => ({ changeId: 'c1', note }));
  await m.send('Sign in');
  await m.leaveAndReturn();
  assert.deepEqual(m.forms(), ['Sign out']);
});

test('a save answered well after the screen was left does not come back', async (t) => {
  const m = await twoChanged(t);
  const answer = m.hold(() => ({ changeId: 'c1', note }));
  await m.send('Sign in');
  await m.leave();
  await answer();
  await m.back();
  assert.deepEqual(m.forms(), ['Sign out']);
});

test('a save refused after the screen was left does come back', async (t) => {
  const m = await twoChanged(t);
  const answer = m.hold(() => json(409, { error: 'refused (tech)', code: 'refused' }));
  await m.send('Sign in');
  await m.leave();
  await answer();
  await m.back();
  assertBoth(m);
});

test('when the owner came back before the good answer, the form goes and the keyboard stays put', async (t) => {
  const m = await twoChanged(t);
  const answer = m.hold(() => ({ changeId: 'c1', note }));
  await m.send('Sign in');
  await m.leaveAndReturn();
  assertBoth(m);
  const before = m.focused();
  await answer();
  assert.deepEqual(m.forms(), ['Sign out']);
  assert.ok(m.focused() === before);
  await m.leaveAndReturn();
  assert.deepEqual(m.forms(), ['Sign out']);
});

test('a form typed in further after the return stays when the earlier save is answered', async (t) => {
  const m = await twoChanged(t);
  const answer = m.hold(() => ({ changeId: 'c1', note }));
  await m.send('Sign in');
  await m.leaveAndReturn();
  await m.set('Sign in', 'Sign in by link');
  await answer();
  assert.equal(m.value('Sign in'), 'Sign in by link');
  await m.leaveAndReturn();
  assert.equal(m.value('Sign in'), 'Sign in by link');
});

test('an item dropped meanwhile shows its note with the typed text on return', async (t) => {
  const m = await twoChanged(t);
  await m.leave();
  await m.reread({ items: [B, C], dropped: [{ ...A, state: 'dropped' }] });
  await m.back();
  await m.reread();
  assert.equal(m.notes().length, 1);
  assert.match(m.notes()[0]!, /"Sign in" was dropped while you were changing it\..*What you wrote: Sign in by mail$/);
});

test('a form with nothing changed is not kept', async (t) => {
  const m = await screen(t);
  await m.change('Sign in');
  assert.equal(store.has(KEY), false);
  await m.set('Sign in', 'Sign in by mail');
  assert.equal(store.has(KEY), true);
  await m.set('Sign in', 'Sign in');
  assert.equal(store.has(KEY), false);
  await m.leaveAndReturn();
  assert.deepEqual(m.forms(), []);
});

const kept = (more: object) => JSON.stringify([{ id: 'a', text: 'x', was: 'Sign in', slice: 1, ...more }]);
for (const [name, stored] of [
  ['unreadable', '{'], ['not a list', '{"a":1}'], ['nothing in the list', '[null]'],
  ['a text that is no text', kept({ text: 4 })], ['a part that is no part', kept({ part: 'half' })],
]) {
  test(`damaged storage (${name}) draws the plan as usual`, async (t) => {
    const m = await screen(t, { [KEY]: stored! });
    assert.deepEqual(m.forms(), []);
    assert.ok(m.labelled('Change: Sign in'));
  });
}

test('a text that is too long is cut to the longest one allowed', async (t) => {
  const m = await screen(t, { [KEY]: kept({ text: 'x'.repeat(1000) }) });
  assert.equal(m.value('Sign in'), 'x'.repeat(300));
});

test('storage that throws draws the plan as usual and keeps what is typed while the page is open', async (t) => {
  const real = globalThis.localStorage;
  const m = await screen(t);
  // Blocked for the forms only: the chosen project is kept by the same storage and is not what is looked at here.
  const no = (key: string) => { if (key === KEY) throw new Error('blocked'); };
  t.after(() => { (globalThis as any).localStorage = real; });
  (globalThis as any).localStorage = {
    getItem: (k: string) => { no(k); return real.getItem(k); },
    setItem: (k: string, v: string) => { no(k); real.setItem(k, v); },
    removeItem: (k: string) => { no(k); real.removeItem(k); },
  };
  await m.leaveAndReturn();
  assert.ok(m.labelled('Change: Sign in'));
  await m.change('Sign in');
  await m.set('Sign in', 'Sign in by mail');
  assert.equal(m.value('Sign in'), 'Sign in by mail');
});

test('full storage leaves no older copy behind', async (t) => {
  const real = globalThis.localStorage;
  const m = await screen(t);
  await m.change('Sign in');
  await m.set('Sign in', 'Sign in by mail');
  t.after(() => { (globalThis as any).localStorage = real; });
  (globalThis as any).localStorage = { ...real, setItem: () => { throw new Error('full'); } };
  await m.set('Sign in', 'Sign in by link');
  assert.equal(m.value('Sign in'), 'Sign in by link');
  assert.equal(store.has(KEY), false);
});

test('the keyboard is not moved on return', async (t) => {
  const m = await twoChanged(t);
  await m.leave();
  const before = m.focused();
  await m.back();
  assertBoth(m);
  assert.ok(m.focused() === before);
});
