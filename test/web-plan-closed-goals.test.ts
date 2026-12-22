// Plan: goals marked done or dropped are folded under the lists and under the empty state, and "Open again" brings one back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, eventSources, find, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { ClosedGoal, Plan } from '../shared/plan.ts';

const { PlanScreen } = await import('../web/src/screens/plan/PlanScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');
const { refreshAll } = await import('../web/src/lib/resource.ts');

const open = { id: 'g0', title: 'Live board', project: 'Notch', progress: { tech: 'none', plain: 'Not started' }, merged: 0, total: 0 };
const A: ClosedGoal = { id: 'g/1', title: 'Run records', project: 'Notch', state: 'done' };
const B: ClosedGoal = { id: 'g2', title: 'Dark icons', project: null, state: 'dropped' };
const plan = (closed: ClosedGoal[], goals = [open]): Plan => ({ goals, ideas: [], projects: [{ id: 'p1', name: 'Notch' }], ...(closed.length && { closed }) });
const done = () => ({ changeId: 'c1', note: { code: 'goal_reopened', tech: 'tech: opened', plain: 'Goal opened again.' } });

async function screen(t: TestContext, first: Plan, saved?: Record<string, string>) {
  const router = createMemoryRouter([{ path: '*', element: createElement(PlanScreen) }], { initialEntries: ['/plan'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { saved });
  let now = first;
  m.net.on('GET /api/plan', () => now);
  openStream();
  const announce = async (topic: string, next: Plan) => {
    now = next;
    await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic }) }); });
    // A read that a change asks for starts a moment later.
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    await m.settle();
  };
  // E-ink has no live stream, so it reads again only when asked ("Update now").
  if (saved) { await act(async () => { refreshAll(); }); await m.settle(); }
  else await announce('plan', first);
  const root = m.box as Node_;
  const labelled = (label: string) => find(root, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label);
  const click = async (b: Node_ | undefined) => { await press(b); await m.settle(); };
  const answers = (route: string, next: Plan) => m.net.on(route, () => { now = next; return done(); });
  const fold = () => find(root, (n) => n.nodeName === 'BUTTON' && /closed goal/.test(n.textContent));
  const heading = (words: string) => find(root, (n) => n.nodeName === 'H2' && n.textContent === words);
  const patches = () => m.net.sent.filter((s) => s.method === 'PATCH').map((s) => [s.path, s.body]);
  return { ...m, root, labelled, click, answers, announce, fold, heading, patches };
}
const active = () => (globalThis as any).document.activeElement as Node_ | null;

test('with no closed goal nothing is drawn', async (t) => {
  const m = await screen(t, plan([]));
  assert.equal(m.view().includes('closed goal'), false);
});

test('the closed goals are folded at first, then show their words', async (t) => {
  const m = await screen(t, plan([A, B]));
  assert.equal(m.fold()!.textContent, 'Show 2 closed goals');
  assert.equal(m.fold()!.attributes['aria-expanded'], 'false');
  assert.equal(m.view().includes('Run records'), false);
  await m.click(m.fold());
  assert.equal(m.fold()!.attributes['aria-expanded'], 'true');
  assert.match(m.view(), /Run recordsNotch · DoneOpen again/);
  assert.match(m.view(), /Dark iconsDroppedOpen again/);
  for (const b of [m.fold()!, m.labelled('Open again: Run records')!, m.labelled('Open again: Dark icons')!]) assert.match(b.attributes.class, /\bmin-h-target\b/);
});

test('one closed goal is named in the singular', async (t) => {
  const m = await screen(t, plan([A]));
  assert.equal(m.fold()!.textContent, 'Show 1 closed goal');
});

test('"Open again" sends one request however often it is pressed, and Undo posts the change', async (t) => {
  const m = await screen(t, plan([A, B]));
  await m.click(m.fold());
  let answer!: () => void;
  const held = new Promise<void>((r) => { answer = r; });
  m.net.on('PATCH /api/goals/g%2F1', async () => { await held; return done(); });
  const button = m.labelled('Open again: Run records')!;
  await press(button);
  await press(button);
  await act(async () => { answer(); });
  await m.settle();
  assert.deepEqual(m.patches(), [['/api/goals/g%2F1', { state: 'open' }]]);
  assert.match(m.view(), /Goal opened again\./);
  m.net.on('POST /api/undo/c1', () => ({ ok: true, changeId: 'c2' }));
  await m.click(byText(m.root, 'button', 'Undo'));
  assert.ok(m.net.sent.some((s) => s.method === 'POST' && s.path === '/api/undo/c1'));
});

test('a refusal shows the server words and the button keeps the keyboard', async (t) => {
  const m = await screen(t, plan([A]));
  await m.click(m.fold());
  m.net.on('PATCH /api/goals/g%2F1', () => json(404, { error: 'That goal is gone.' }));
  await m.click(m.labelled('Open again: Run records'));
  assert.ok(m.view().includes('That goal is gone.'));
  const button = m.labelled('Open again: Run records')!;
  assert.equal(button.attributes.disabled, undefined);
  assert.ok(active() === button, 'the keyboard is on the button');
});

for (const [name, pressed, left] of [['the first', A, B], ['the last', B, A]] as const) {
  test(`after ${name} row leaves, the keyboard is on the remaining closed goal`, async (t) => {
    const m = await screen(t, plan([A, B]));
    await m.click(m.fold());
    m.answers(`PATCH /api/goals/${encodeURIComponent(pressed.id)}`, plan([left]));
    await m.click(m.labelled(`Open again: ${pressed.title}`));
    await m.announce('plan', plan([left]));
    assert.ok(active() === m.labelled(`Open again: ${left.title}`), 'the other row has the keyboard');
  });
}

test('after the last closed goal leaves, the keyboard is on the goals heading', async (t) => {
  const m = await screen(t, plan([A]));
  await m.click(m.fold());
  m.answers('PATCH /api/goals/g%2F1', plan([]));
  await m.click(m.labelled('Open again: Run records'));
  await m.announce('plan', plan([]));
  assert.ok(active() === m.heading('Goals, in order'), 'the goals heading has the keyboard');
});

test('the closed goals also show under the empty state, and opening one brings the lists', async (t) => {
  const m = await screen(t, plan([A], []));
  assert.ok(m.heading('Nothing to plan yet.'));
  await m.click(m.fold());
  m.answers('PATCH /api/goals/g%2F1', plan([]));
  await m.click(m.labelled('Open again: Run records'));
  await m.announce('plan', plan([]));
  assert.ok(active() === m.heading('Goals, in order'), 'the goals heading has the keyboard');
});

test('a "loops" change makes Plan read again', async (t) => {
  const m = await screen(t, plan([]));
  await m.announce('loops', plan([B]));
  assert.equal(m.fold()!.textContent, 'Show 1 closed goal');
});

test('E-ink has pages of closed goals', async (t) => {
  const many = Array.from({ length: 7 }, (_, i): ClosedGoal => ({ id: `c${i}`, title: `Closed ${i}`, project: null, state: 'done' }));
  const m = await screen(t, plan(many), { 'vibmngr-appearance': 'eink' });
  await m.click(m.fold());
  assert.ok(m.labelled('Open again: Closed 4'));
  assert.equal(m.labelled('Open again: Closed 5'), undefined);
  await m.click(byText(m.root, 'button', 'Next page'));
  assert.ok(m.labelled('Open again: Closed 5'));
});
