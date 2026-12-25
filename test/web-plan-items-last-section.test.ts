// Plan: when the last thing in "What the app must have" goes away, the section leaves the page. A keyboard that was in it
// moves to a heading that stays; one that is elsewhere, or a change of project, is left alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { createElement, eventSources, find, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { PlanItem, PlanItems as Answer } from '../shared/plan.ts';

const { PlanScreen } = await import('../web/src/screens/plan/PlanScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');
const { refreshAll } = await import('../web/src/lib/resource.ts');
const { SCOPE_KEY, setScope } = await import('../web/src/lib/scope.ts');

const item = (id: string, text: string, more: Partial<PlanItem> = {}): PlanItem =>
  ({ id, projectId: 'p1', kind: 'part', text, askedBy: 'owner', slice: 1, state: 'open', dropSuggested: null, createdAt: 1, ...more });
const A = item('a', 'Sign in');
const B = item('b', 'Sign out');
const NONE: Answer = { items: [], dropped: [] };
const ONE: Answer = { items: [A], dropped: [] };
const goal = { id: 'g1', title: 'Live board', project: 'Notch', progress: { tech: '1/4 tasks merged', plain: '1 of 4 tasks merged' }, merged: 1, total: 4 };
const projects = [{ id: 'p1', name: 'Notch' }, { id: 'p2', name: 'Suite' }];
const NOTHING = 'Nothing to plan yet.';
const SECTION = 'What the app must have';

/** As in a browser: what has the keyboard loses it to the page body when it leaves the page. The harness keeps it. */
function loseKeyboardWithNode(t: TestContext, doc: any) {
  let at: Node_ | null = doc.activeElement;
  Object.defineProperty(doc, 'activeElement', { configurable: true, get: () => (at?.isConnected ? at : doc.body), set: (n) => { at = n; } });
  t.after(() => Object.defineProperty(doc, 'activeElement', { configurable: true, writable: true, enumerable: true, value: null }));
}

async function plan(t: TestContext, first: Answer, goals: (typeof goal)[] = []) {
  let now = first;
  const router = createMemoryRouter([{ path: '*', element: createElement(PlanScreen) }], { initialEntries: ['/plan'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { saved: { [SCOPE_KEY]: 'p1' } });
  const doc = m.box.ownerDocument as any;
  loseKeyboardWithNode(t, doc);
  m.net.on('GET /api/projects', () => ({ projects: projects.map((p) => ({ id: p.id, values: { name: p.name } })) }));
  for (const p of ['p1', 'p2']) {
    m.net.on(`GET /api/plan?project=${p}`, () => ({ goals, ideas: [], projects }));
    m.net.on(`GET /api/queue?project=${p}`, () => ({ tasks: [] }));
  }
  m.net.on('GET /api/projects/p1/plan-items', () => now);
  m.net.on('GET /api/projects/p2/plan-items', () => NONE);
  const later = async () => {
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    await m.settle();
  };
  /** The lists are read again, as after a change made elsewhere. */
  const reread = async (next: Answer) => {
    now = next;
    await act(async () => { refreshAll(); eventSources[0]?.onmessage?.({ data: JSON.stringify({ topic: 'plan' }) }); });
    await later();
  };
  openStream();
  await reread(first);
  const root = m.box as Node_;
  const labelled = (label: string) => find(root, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label)!;
  const heading = (words: string) => find(root, (n) => n.nodeName === 'H2' && n.textContent === words);
  const click = async (n: Node_) => { await act(async () => { await press(n); }); await later(); };
  const focus = (n: Node_) => { (n as any).focus(); assert.ok(doc.activeElement === n); };
  const active = () => doc.activeElement as Node_;
  const form = () => find(root, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === 'Rewording: Sign in')!;
  const input = () => find(form(), (n) => n.nodeName === 'INPUT')!;
  const type = async (to: string) => { await act(async () => { props(input()).onChange({ target: { value: to } }); }); };
  /** A plan of one item whose changed form became a note when the item was taken away. */
  const leaveNote = async (next: Answer) => {
    await click(labelled('Change: Sign in'));
    await type('Sign in by mail');
    await reread(next);
  };
  return { ...m, doc, root, later, reread, labelled, heading, click, focus, active, form, input, type, leaveNote };
}
type Screen = Awaited<ReturnType<typeof plan>>;

const WHERE: [string, (typeof goal)[], string][] = [
  ['the empty state\'s heading', [], NOTHING],
  ['the goals\' heading', [goal], 'Goals, in order'],
];
const FROM: [string, (m: Screen) => Promise<Node_>][] = [
  ['in the unchanged form', async (m) => { await m.click(m.labelled('Change: Sign in')); return m.input(); }],
  ['on "Change"', async (m) => m.labelled('Change: Sign in')],
];

for (const [name, goals, words] of WHERE) {
  test(`"Close" on the last note of an empty plan puts the keyboard on ${name}`, async (t) => {
    const m = await plan(t, ONE, goals);
    await m.leaveNote(NONE);
    const close = m.labelled('Close: Sign in');
    m.focus(close);
    await m.click(close);
    assert.equal(m.heading(SECTION), undefined, 'the section is gone');
    assert.ok(m.heading(words));
    assert.ok(m.active() === m.heading(words));
  });

  for (const [from, at] of FROM) {
    test(`a read that takes the last item while the keyboard is ${from} puts it on ${name}`, async (t) => {
      const m = await plan(t, ONE, goals);
      m.focus(await at(m));
      await m.reread(NONE);
      assert.equal(m.heading(SECTION), undefined, 'the section is gone');
      assert.ok(m.heading(words));
      assert.ok(m.active() === m.heading(words));
    });
  }

  test(`a keyboard outside the section stays where it is, with ${name} on the page`, async (t) => {
    const m = await plan(t, ONE, goals);
    const outside = find(m.root, (n) => n.nodeName === 'H1')!;
    m.focus(outside);
    await m.reread(NONE);
    assert.equal(m.heading(SECTION), undefined);
    assert.ok(m.active() === outside);
  });
}

test('while another note keeps the section, "Close" leaves the keyboard on its heading', async (t) => {
  const m = await plan(t, { items: [A, B], dropped: [] });
  await m.click(m.labelled('Change: Sign out'));
  await act(async () => {
    const f = find(m.root, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === 'Rewording: Sign out')!;
    props(find(f, (n) => n.nodeName === 'INPUT')!).onChange({ target: { value: 'Leave' } });
  });
  await m.leaveNote(NONE);
  const close = m.labelled('Close: Sign in');
  m.focus(close);
  await m.click(close);
  assert.ok(m.labelled('Close: Sign out'));
  assert.ok(m.active() === m.heading(SECTION));
});

test('while a dropped item keeps the section, the keyboard goes to its heading', async (t) => {
  const m = await plan(t, ONE);
  m.focus(m.labelled('Change: Sign in'));
  const dropped: Answer = { items: [], dropped: [{ ...A, state: 'dropped' }] };
  await m.leaveNote(dropped);
  const close = m.labelled('Close: Sign in');
  m.focus(close);
  await m.click(close);
  assert.ok(m.active() === m.heading(SECTION));
});

test('choosing another project moves the keyboard nowhere', async (t) => {
  const m = await plan(t, ONE);
  // Visited once, so the other project is drawn in the same step as this one leaves.
  await act(async () => { setScope('p2'); });
  await m.later();
  await act(async () => { setScope('p1'); });
  await m.later();
  m.focus(m.labelled('Change: Sign in'));
  await act(async () => { setScope('p2'); });
  await m.later();
  assert.equal(m.heading(SECTION), undefined);
  assert.ok(m.heading(NOTHING));
  assert.ok(m.active() === m.doc.body);
});
