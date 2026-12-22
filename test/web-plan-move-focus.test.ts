// Plan: goals are drawn by their place, so after "Move up" or "Move down" the keyboard follows the goal that moved,
// once the new order has been read. "Top" sends it to the queue's heading, a refusal back to the pressed button, and
// an idea's buttons name their idea.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { createElement, eventSources, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { Plan, QueueTask } from '../shared/plan.ts';

const { PlanScreen } = await import('../web/src/screens/plan/PlanScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');
const { readAgain } = await import('../web/src/lib/api.ts');

const goal = (id: string, title: string) => ({ id, title, project: 'Notch', progress: { tech: '1/4 tasks merged', plain: '1 of 4 tasks merged' }, merged: 1, total: 4 });
const idea = (id: string, text: string) => ({ id, text, project: 'Notch', projectId: 'p1', state: 'new' as const, status: null });
const task = (id: string, title: string): QueueTask => ({ id, title, project: 'Notch', priority: 'medium', why: null });
const A = goal('g1', 'Live board');
const B = goal('g2', 'Run records');
const C = goal('g3', 'Quiet hours');
const WITH: Plan = { goals: [A, B, C], ideas: [idea('i1', 'Dark icons'), idea('i2', 'Weekly summary')], projects: [{ id: 'p1', name: 'Notch' }] };
const TASKS = [task('T-1', 'Draw the board'), task('T-2', 'Save the run')];
const done = { changeId: 'c1', note: { code: 'changed', tech: 'tech: Changed.', plain: 'Changed.' } };

async function plan(t: TestContext, { first = WITH.goals, saved }: { first?: Plan['goals']; saved?: Record<string, string> } = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(PlanScreen) }], { initialEntries: ['/plan'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { saved });
  let goals = first;
  let tasks = TASKS;
  m.net.on('GET /api/plan', () => ({ ...WITH, goals }));
  m.net.on('GET /api/queue', () => ({ tasks }));
  // E-ink has no live stream, so there the lists are asked to read again directly.
  openStream();
  const reread = async () => {
    await act(async () => {
      // The direct way waits a moment before it reads, so the answer is given time to arrive.
      if (saved) { readAgain(); await new Promise((r) => setTimeout(r, 100)); }
      else eventSources[0].onmessage!({ data: JSON.stringify({ topic: 'plan' }) });
    });
    await m.settle();
  };
  await reread();
  const root = m.box as Node_;
  const labelled = (label: string) => find(root, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label);
  const click = async (button: Node_ | undefined) => { await press(button); await m.settle(); };
  /** The server makes the change: the next read has the new order. */
  const moves = (id: string, next: typeof goals) => m.net.on(`POST /api/goals/${id}/move`, () => { goals = next; return done; });
  const tops = (id: string, next: typeof tasks) => m.net.on(`POST /api/tasks/${id}/top`, () => { tasks = next; return done; });
  const posted = () => m.net.sent.filter((s) => s.method === 'POST').map((s) => [s.path, s.body]);
  return { ...m, root, labelled, click, moves, tops, posted, reread };
}

const active = () => (globalThis as any).document.activeElement as Node_ | null;
const focused = () => active()?.attributes['aria-label'];
const onHeading = (words: string) => active()?.nodeName === 'H2' && active()!.textContent === words;
const enabled = (n: Node_) => !props(n).disabled;

test('after "Move down" the keyboard goes with the goal, and pressing again moves the same goal', async (t) => {
  const m = await plan(t);
  m.moves('g1', [B, A, C]);
  await m.click(m.labelled('Move down: Live board'));
  await m.reread();
  assert.equal(focused(), 'Move down: Live board');
  assert.ok(active() === m.labelled('Move down: Live board'), 'the button of the second place');
  assert.ok(enabled(active()!));

  m.moves('g1', [B, C, A]);
  await m.click(active()!);
  await m.reread();
  assert.deepEqual(m.posted(), [['/api/goals/g1/move', { dir: 'down' }], ['/api/goals/g1/move', { dir: 'down' }]]);
  assert.equal(focused(), 'Move up: Live board', 'at the last place "Move down" is off');
  assert.ok(enabled(active()!));
});

test('moving a goal up to the first place puts the keyboard on its "Move down"', async (t) => {
  const m = await plan(t);
  m.moves('g2', [B, A, C]);
  await m.click(m.labelled('Move up: Run records'));
  await m.reread();
  assert.equal(focused(), 'Move down: Run records');
  assert.ok(enabled(active()!));
});

test('after "Top" the keyboard is on the queue heading', async (t) => {
  const m = await plan(t);
  m.tops('T-2', [TASKS[1], TASKS[0]]);
  await m.click(m.labelled('Top: Save the run'));
  await m.reread();
  assert.ok(onHeading('Queue'), 'the queue heading has the keyboard');
  assert.equal(active()!.attributes.tabindex, '-1', 'the heading is not a tab stop');
});

for (const [label, route] of [['Move down: Live board', 'POST /api/goals/g1/move'], ['Top: Save the run', 'POST /api/tasks/T-2/top']]) {
  test(`a refused "${label}" leaves the keyboard on that button`, async (t) => {
    const m = await plan(t);
    m.net.on(route, () => json(400, { error: 'That cannot be moved.' }));
    const button = m.labelled(label)!;
    // A browser drops the keyboard from a button that is switched off while the change runs.
    await act(async () => { props(button).onClick({ currentTarget: button }); (globalThis as any).document.activeElement = null; });
    await m.settle();
    assert.ok(m.view().includes('That cannot be moved.'));
    assert.equal(focused(), label);
    assert.ok(enabled(active()!));
  });
}

test('a keyboard moved elsewhere before the new order arrives stays there', async (t) => {
  const m = await plan(t);
  m.moves('g1', [B, A, C]);
  const other = m.labelled('Rename: Quiet hours')!;
  // Pressed and moved on in one step, so the re-read comes after.
  await act(async () => {
    const button = m.labelled('Move down: Live board')!;
    button.focus();
    props(button).onClick({ currentTarget: button });
    other.focus();
  });
  await m.settle();
  await m.reread();
  assert.ok(active() === other, 'the other control keeps the keyboard');
});

test('on E-ink, a goal moved to another page leaves the keyboard on the goals heading', async (t) => {
  const many = [1, 2, 3, 4, 5, 6].map((n) => goal(`g${n}`, `Goal ${n}`));
  const m = await plan(t, { first: many, saved: { 'vibmngr-appearance': 'eink' } });
  m.moves('g5', [...many.slice(0, 4), many[5], many[4]]);
  await m.click(m.labelled('Move down: Goal 5'));
  await m.reread();
  assert.equal(m.labelled('Move up: Goal 5'), undefined, 'it is on the next page');
  assert.ok(onHeading('Goals, in order'), 'the goals heading has the keyboard');
});

test('each idea button names its idea', async (t) => {
  const m = await plan(t);
  const labels = ['Shape it: Dark icons', 'Drop: Dark icons', 'Shape it: Weekly summary', 'Drop: Weekly summary'];
  for (const label of labels) assert.ok(m.labelled(label), label);
  assert.equal(m.labelled('Drop: Dark icons')!.textContent, 'Drop');
  assert.equal(m.labelled('Shape it: Dark icons')!.textContent, 'Shape it');
});
