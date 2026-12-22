// Plan: "Shape it" removes its own button, so the keyboard moves to the ideas heading. Closing or dropping the last thing
// on Plan replaces the lists, so the keyboard moves to the empty state's heading. Nothing else moves it there.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, eventSources, find, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { Plan } from '../shared/plan.ts';

const { PlanScreen } = await import('../web/src/screens/plan/PlanScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');

const goal = (id: string, title: string) => ({ id, title, project: 'Notch', progress: { tech: '1/4 tasks merged', plain: '1 of 4 tasks merged' }, merged: 1, total: 4 });
const idea = (id: string, text: string) => ({ id, text, project: 'Notch', projectId: 'p1', state: 'new' as const, status: null });
const projects = [{ id: 'p1', name: 'Notch' }];
const EMPTY: Plan = { goals: [], ideas: [], projects };
const ONE_GOAL: Plan = { goals: [goal('g1', 'Live board')], ideas: [], projects };
const ONE_IDEA: Plan = { goals: [], ideas: [idea('i1', 'Dark icons')], projects };
const done = () => ({ changeId: 'c1', note: { code: 'changed', tech: 'tech: Changed.', plain: 'Changed.' } });
const NOTHING = 'Nothing to plan yet.';

async function plan(t: TestContext, first: Plan) {
  const router = createMemoryRouter([{ path: '*', element: createElement(PlanScreen) }], { initialEntries: ['/plan'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  let now = first;
  m.net.on('GET /api/plan', () => now);
  m.net.on('GET /api/queue', () => ({ tasks: [] }));
  openStream();
  /** A stream message, with what the server now has. */
  const announce = async (next?: Plan) => {
    if (next) now = next;
    await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic: 'plan' }) }); });
  };
  const reread = async (next?: Plan) => { await announce(next); await m.settle(); };
  await reread();
  const root = m.box as Node_;
  const labelled = (label: string) => find(root, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label);
  const click = async (button: Node_) => { await press(button); await m.settle(); };
  const answers = (route: string, next: Plan) => m.net.on(route, () => { now = next; return done(); });
  const heading = (words: string) => find(root, (n) => n.nodeName === 'H2' && n.textContent === words);
  return { ...m, root, labelled, click, answers, announce, reread, heading };
}

const active = () => (globalThis as any).document.activeElement as Node_ | null;
/** The focused element is the heading now in the page: the fake page keeps the focus on a removed node. */
const onHeading = (m: Awaited<ReturnType<typeof plan>>, words: string) => m.heading(words) !== undefined && active() === m.heading(words);

test('after "Shape it" the keyboard is on the ideas heading', async (t) => {
  const m = await plan(t, ONE_IDEA);
  m.answers('POST /api/ideas/i1/shape', { ...ONE_IDEA, ideas: [{ ...ONE_IDEA.ideas[0], state: 'shaping', status: { tech: 'shaping', plain: 'Being shaped' } }] });
  await m.click(byText(m.root, 'button', 'Shape it')!);
  await m.reread();
  assert.equal(byText(m.root, 'button', 'Shape it'), undefined, 'the button is gone');
  assert.ok(onHeading(m, 'Ideas'), 'the ideas heading has the keyboard');
});

test('a refused "Shape it" does not move the keyboard to the ideas heading', async (t) => {
  const m = await plan(t, ONE_IDEA);
  m.net.on('POST /api/ideas/i1/shape', () => json(409, { error: 'That idea is already being shaped.' }));
  await m.click(byText(m.root, 'button', 'Shape it')!);
  assert.ok(m.view().includes('That idea is already being shaped.'));
  assert.equal(onHeading(m, 'Ideas'), false);
});

const LAST: [string, Plan, string, (m: Awaited<ReturnType<typeof plan>>) => Node_][] = [
  ['Mark done', ONE_GOAL, 'PATCH /api/goals/g1', (m) => m.labelled('Mark done: Live board')!],
  ['Drop goal', ONE_GOAL, 'PATCH /api/goals/g1', (m) => m.labelled('Drop: Live board')!],
  ['Drop', ONE_IDEA, 'POST /api/ideas/i1/drop', (m) => byText(m.root, 'button', 'Drop')!],
];
for (const [label, first, route, button] of LAST) {
  test(`after "${label}" on the only thing on Plan the keyboard is on the empty state's heading`, async (t) => {
    const m = await plan(t, first);
    m.answers(route, EMPTY);
    await m.click(button(m));
    await m.reread();
    assert.ok(onHeading(m, NOTHING), 'the heading in the page has the keyboard');
    assert.equal(active()!.attributes.tabindex, '-1', 'the heading is not a tab stop');
  });

  test(`"${label}": the same when the lists are read again before the server answers`, async (t) => {
    const m = await plan(t, first);
    let answer!: () => void;
    const held = new Promise<void>((r) => { answer = r; });
    m.net.on(route, async () => { await held; return done(); });
    // No settling while the answer is held: settling waits for every request.
    await press(button(m));
    await m.announce(EMPTY);
    for (let i = 0; i < 100 && !m.heading(NOTHING); i++) await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
    assert.ok(m.heading(NOTHING), 'the lists are replaced before the answer');
    await act(async () => { answer(); });
    await m.settle();
    assert.ok(onHeading(m, NOTHING));
  });
}

test('opening an empty Plan does not focus its heading', async (t) => {
  const m = await plan(t, EMPTY);
  assert.ok(m.heading(NOTHING));
  assert.equal(onHeading(m, NOTHING), false);
});

test("someone else's change that empties Plan does not move the keyboard", async (t) => {
  const m = await plan(t, ONE_GOAL);
  await m.reread(EMPTY);
  assert.ok(m.heading(NOTHING));
  assert.equal(onHeading(m, NOTHING), false);
});

test('a change that left something is forgotten when someone else empties Plan later', async (t) => {
  const two: Plan = { ...ONE_GOAL, ideas: ONE_IDEA.ideas };
  const m = await plan(t, two);
  m.answers('PATCH /api/goals/g1', ONE_IDEA);
  await m.click(m.labelled('Mark done: Live board')!);
  await m.reread();
  await m.reread(EMPTY);
  assert.ok(m.heading(NOTHING));
  assert.equal(onHeading(m, NOTHING), false);
});
