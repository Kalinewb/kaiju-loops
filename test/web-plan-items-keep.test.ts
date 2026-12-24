// Plan: "Keep" beside an agent's suggestion to drop an item. One press is one request with Undo, and no dialog.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, find, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { PlanItem, PlanItems } from '../shared/plan.ts';

const { PlanScreen } = await import('../web/src/screens/plan/PlanScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { RouterProvider, createMemoryRouter } = await import('react-router-dom');
const { refreshAll } = await import('../web/src/lib/resource.ts');
const { setMe } = await import('../web/src/lib/me.ts');

const item = (id: string, text: string, more: Partial<PlanItem> = {}): PlanItem =>
  ({ id, projectId: 'p1', kind: 'part', text, askedBy: 'owner', slice: 1, state: 'open', dropSuggested: null, createdAt: 1, ...more });
const A = item('a', 'Sign in', { dropSuggested: 'It is the same as another line.' });
const B = item('b', 'Sign out');
const note = { code: 'plan_item_kept', tech: 'plan item a kept (tech)', plain: 'Kept in the plan.' };

async function screen(t: TestContext, items: PlanItem[] = [A, B], advanced = false) {
  const router = createMemoryRouter([{ path: '*', element: createElement(PlanScreen) }], { initialEntries: ['/plan'] });
  const me = advanced ? { user: { id: 'u1', name: 'Owner' }, mode: 'advanced' as const, setup: 'guided' as const } : undefined;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me });
  if (me) await act(async () => { setMe(me); });
  let now: PlanItems = { items, dropped: [] };
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p1', values: { name: 'Notch' } }], choices: { machines: [] } }));
  m.net.on('GET /api/plan', () => ({ goals: [], ideas: [], projects: [{ id: 'p1', name: 'Notch' }] }));
  m.net.on('GET /api/queue', () => ({ tasks: [] }));
  m.net.on('GET /api/projects/p1/plan-items', () => now);
  const later = async () => {
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    await m.settle();
  };
  await act(async () => { refreshAll(); });
  await later();
  const root = m.box as Node_;
  const labelled = (label: string) => find(root, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label);
  const button = (words: string) => byText(root, 'button', words);
  const click = async (b: Node_ | undefined) => { await press(b); await later(); };
  const kept = () => { now = { items: now.items.map((i) => ({ ...i, dropSuggested: null })), dropped: [] }; };
  const changes = () => m.net.sent.filter((s) => s.method !== 'GET').map((s) => [s.method, s.path]);
  return { ...m, root, labelled, button, click, later, kept, changes };
}
const active = () => (globalThis as any).document.activeElement as Node_ | null;

test('the button is there only beside a suggestion, large enough, and its name holds the item', async (t) => {
  const m = await screen(t);
  assert.match(m.view(), /Suggested: drop this\. It is the same as another line\.Keep/);
  assert.match(m.labelled('Keep: Sign in')!.attributes.class, /\bmin-h-target\b/);
  assert.equal(m.labelled('Keep: Sign out'), undefined);
});

for (const advanced of [false, true]) {
  test(`two quick presses send one request, Undo is offered and the keyboard goes to "Change" (${advanced ? 'Advanced' : 'Simple'})`, async (t) => {
    const m = await screen(t, [A, B], advanced);
    let answer!: () => void;
    const held = new Promise<void>((r) => { answer = r; });
    m.net.on('POST /api/plan-items/a/keep', async () => { await held; m.kept(); return { changeId: 'c1', note }; });
    const b = m.labelled('Keep: Sign in');
    await press(b);
    await press(b);
    await act(async () => { answer(); });
    await m.later();
    assert.deepEqual(m.changes(), [['POST', '/api/plan-items/a/keep']]);
    assert.ok(m.view().includes(advanced ? note.tech : note.plain));
    assert.ok(m.button('Undo'));
    assert.equal(m.labelled('Keep: Sign in'), undefined);
    assert.ok(active() === m.labelled('Change: Sign in'));
    assert.equal(dialogs(m.box).length, 0);
    m.net.on('POST /api/undo/c1', () => ({ ok: true, changeId: 'c2' }));
    await m.click(m.button('Undo'));
    assert.equal(m.changes().at(-1)![1], '/api/undo/c1');
  });
}

test('a row that is done has no "Change", so the keyboard goes to the heading', async (t) => {
  const m = await screen(t, [{ ...A, state: 'done' }, B]);
  m.net.on('POST /api/plan-items/a/keep', () => { m.kept(); return { changeId: 'c1', note }; });
  await m.click(m.labelled('Keep: Sign in'));
  assert.ok(active() === find(m.root, (n) => n.nodeName === 'H2' && n.textContent === 'What the app must have'));
});

for (const advanced of [false, true]) {
  test(`a refusal is said in the ${advanced ? 'technical' : 'plain'} wording and keeps the keyboard on the button`, async (t) => {
    const m = await screen(t, [A, B], advanced);
    m.net.on('POST /api/plan-items/a/keep', () => json(403, { error: 'Only you can keep this.', tech: 'keep refused (403)', code: 'plan_item_keep_owner_only' }));
    await m.click(m.labelled('Keep: Sign in'));
    assert.ok(m.view().includes(advanced ? 'keep refused (403)' : 'Only you can keep this.'));
    assert.ok(active() === m.labelled('Keep: Sign in'));
    assert.equal(dialogs(m.box).length, 0);
  });
}
