// Plan is short: goals and the queue are open, the ideas and what the app must have are folded away until wanted. A closed
// title says how many there are and how many wait for the owner, typed text is kept while a part is closed, and a heading
// that takes the keyboard opens its part first.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, eventSources, find, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { Plan, PlanIdea, PlanItem, PlanItems } from '../shared/plan.ts';

const { PlanScreen } = await import('../web/src/screens/plan/PlanScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');
const { refreshAll } = await import('../web/src/lib/resource.ts');

const goal = { id: 'g1', title: 'Live board', project: 'Notch', progress: { tech: 'none', plain: 'Not started' }, merged: 0, total: 0 };
const queued = { id: 'N-1', title: 'Now playing', project: 'Notch', priority: 'medium' as const, why: null };
const idea = (id: string, text: string, more: Partial<PlanIdea> = {}): PlanIdea =>
  ({ id, text, project: 'Notch', projectId: 'p1', state: 'new', status: null, ...more });
const item = (id: string, text: string, more: Partial<PlanItem> = {}): PlanItem =>
  ({ id, projectId: 'p1', kind: 'part', text, askedBy: 'owner', slice: 1, state: 'open', dropSuggested: null, createdAt: 1, ...more });

const IDEAS = [idea('i1', 'Team presets'), idea('i2', 'Audits', { state: 'shaping', status: { tech: 'shaping', plain: 'Being shaped.' } })];
const ITEMS: PlanItems = { items: [item('a', 'Sign in'), item('b', 'Sign out')], dropped: [item('z', 'Old page', { state: 'dropped' })] };
const PARTS = ['Ideas', 'What the app must have'];
const done = () => ({ changeId: 'c1', note: { code: 'x', tech: 'changed (tech)', plain: 'The plan is changed.' } });
const ADDRESS = '/api/projects/p1/plan-items';

async function screen(t: TestContext, o: { width?: number; appearance?: string; ideas?: PlanIdea[]; items?: PlanItems; kept?: object[] } = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(PlanScreen) }], { initialEntries: ['/plan'] });
  const saved: Record<string, string> = {};
  if (o.appearance) saved['vibmngr-appearance'] = o.appearance;
  if (o.kept) saved['vibmngr-draft-plan-items-p1'] = JSON.stringify(o.kept);
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { width: o.width, saved });
  const now = { ideas: o.ideas ?? IDEAS, items: o.items ?? ITEMS };
  m.net.on('GET /api/plan', (): Plan => ({ goals: [goal], ideas: now.ideas, projects: [{ id: 'p1', name: 'Notch' }] }));
  m.net.on('GET /api/queue', () => ({ tasks: [queued] }));
  m.net.on(`GET ${ADDRESS}`, () => now.items);
  openStream();
  const later = async () => {
    // A read that a change asks for starts a moment later.
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    await m.settle();
  };
  await act(async () => { refreshAll(); });
  await later();
  /** The server says something changed, and the screen reads it. */
  const changed = async (next: Partial<typeof now>) => {
    Object.assign(now, next);
    if (o.appearance === 'eink') await act(async () => refreshAll());
    else await act(async () => { eventSources[0]!.onmessage!({ data: JSON.stringify({ topic: 'plan' }) }); });
    await later();
  };
  const root = m.box as Node_;
  const labelled = (label: string) => find(root, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label);
  const click = async (b: Node_ | undefined) => { await press(b); await later(); };
  return { ...m, root, now, later, changed, labelled, click };
}

const all = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
const summary = (fold: Node_) => fold.childNodes[0] as Node_;
const heading = (box: Node_, title: string) => find(box, (n) => n.nodeName === 'H2' && n.textContent === title)!;
const fold = (box: Node_, title: string) => all(box, 'DETAILS').find((d) => find(summary(d), (n) => n.nodeName === 'H2')!.textContent === title)!;
const isOpen = (d: Node_) => 'open' in d.attributes;
/** What the browser itself does when a summary is pressed, by pointer, Enter or Space. */
async function toggle(d: Node_) {
  await press(summary(d));
  if (isOpen(d)) delete d.attributes.open;
  else d.attributes.open = '';
}
const active = () => (globalThis as any).document.activeElement as Node_ | null;
const inside = (box: Node_, label: string) => {
  const found = find(box, (n) => n.nodeName === 'LABEL' && n.textContent === label)!;
  return find(box, (n) => n.nodeName === 'INPUT' && n.attributes.id === (found.attributes.for ?? props(found).htmlFor))!;
};
const type = async (input: Node_, value: string) => { await act(async () => { props(input).onChange({ target: { value } }); }); };

for (const width of [1200, 390]) {
  test(`${width}px: the ideas and what the app must have are closed at first, with their counts; goals and the queue are open`, async (t) => {
    const m = await screen(t, { width });
    assert.deepEqual(all(m.root, 'DETAILS').map((d) => summary(d).textContent), ['Ideas 2 · 1 waits for you', 'What the app must have 2']);
    for (const title of PARTS) {
      const d = fold(m.root, title);
      assert.equal(summary(d).nodeName, 'SUMMARY', 'the summary comes first, so the keyboard and a press open it');
      assert.match(summary(d).attributes.class, /\bmin-h-target\b/);
      assert.equal(isOpen(d), false, `${title} is closed`);
    }
    for (const title of ['Goals, in order', 'Queue']) assert.equal(heading(m.root, title).closest('details'), null, `${title} is open`);
    assert.match(fold(m.root, 'Ideas').textContent, /Team presets/);
    assert.match(fold(m.root, 'What the app must have').textContent, /Sign in/);
  });
}

test('a closed title says what waits for the owner, and nothing when nothing does', async (t) => {
  const m = await screen(t, { ideas: [] });
  const titles = () => all(m.root, 'DETAILS').map((d) => summary(d).textContent);
  assert.deepEqual(titles(), ['Ideas 0', 'What the app must have 2']);
  await m.changed({
    ideas: [idea('i1', 'One'), idea('i3', 'Two')],
    items: { items: [item('a', 'Sign in', { dropSuggested: 'Not used.' }), item('b', 'Sign out')], dropped: [] },
  });
  assert.deepEqual(titles(), ['Ideas 2 · 2 wait for you', 'What the app must have 2 · 1 waits for you']);
});

test('typed text is kept while its part is closed and opened again, and a new read leaves it open', async (t) => {
  const m = await screen(t);
  const part = () => fold(m.root, 'What the app must have');
  await toggle(part());
  await m.click(m.labelled('Change: Sign in'));
  await type(inside(part(), 'What it should say'), 'Log in');
  await m.click(byText(part(), 'button', 'Add to the plan'));
  await type(inside(part(), 'What should it say?'), 'Export');
  await toggle(part());
  assert.equal(isOpen(part()), false);
  await toggle(part());
  await m.changed({});
  assert.equal(isOpen(part()), true);
  assert.equal(props(inside(part(), 'What it should say')).value, 'Log in');
  assert.equal(props(inside(part(), 'What should it say?')).value, 'Export');
});

test('a note with typed text waits for the owner in the closed title', async (t) => {
  const m = await screen(t);
  const part = () => fold(m.root, 'What the app must have');
  await toggle(part());
  await m.click(m.labelled('Change: Sign in'));
  await type(inside(part(), 'What it should say'), 'Log in');
  await toggle(part());
  await m.changed({ items: { items: [item('b', 'Sign out')], dropped: [item('a', 'Sign in', { state: 'dropped' })] } });
  assert.equal(summary(part()).textContent, 'What the app must have 1 · 1 waits for you');
  assert.equal(isOpen(part()), false, 'a read does not open it');
});

test('a rewording kept from an earlier visit waits for the owner in the closed title until it is cancelled', async (t) => {
  const m = await screen(t, { kept: [{ id: 'a', text: 'Log in', was: 'Sign in', slice: 1 }] });
  const part = () => fold(m.root, 'What the app must have');
  assert.equal(summary(part()).textContent, 'What the app must have 2 · 1 waits for you');
  assert.equal(isOpen(part()), false);
  await toggle(part());
  assert.equal(props(inside(part(), 'What it should say')).value, 'Log in');
  await m.click(byText(part(), 'button', 'Cancel'));
  assert.equal(summary(part()).textContent, 'What the app must have 2');
});

for (const [name, label, address, title] of [
  ['an idea is dropped', 'Drop: Team presets', 'POST /api/ideas/i1/drop', 'Ideas'],
  ['a plan item is dropped', 'Drop: Sign in', 'POST /api/plan-items/a/drop', 'What the app must have'],
] as const) {
  test(`when ${name}, the heading that takes the keyboard opens its closed part first`, async (t) => {
    const m = await screen(t);
    // Pressed while open; the part is closed before the answer arrives.
    let answer!: () => void;
    const held = new Promise<void>((done) => { answer = done; });
    m.net.on(address, async () => { await held; return done(); });
    await toggle(fold(m.root, title));
    await press(m.labelled(label));
    delete fold(m.root, title).attributes.open;
    await act(async () => { answer(); });
    await m.later();
    assert.ok(active() === heading(m.root, title), 'the keyboard is on the heading');
    assert.equal(heading(m.root, title).attributes.tabindex, '-1');
    assert.equal(isOpen(fold(m.root, title)), true);
    assert.ok(byText(m.root, 'button', 'Undo'), 'Undo is offered');
  });
}

test('E-ink: the parts are folds, and a new read leaves an opened one open', async (t) => {
  const m = await screen(t, { appearance: 'eink' });
  await toggle(fold(m.root, 'Ideas'));
  await m.changed({ ideas: [idea('i4', 'Fresh idea')] });
  assert.equal(isOpen(fold(m.root, 'Ideas')), true);
  assert.equal(summary(fold(m.root, 'Ideas')).textContent, 'Ideas 1 · 1 waits for you');
});
