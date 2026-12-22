// Plan: "Mark done", "Drop goal" and an idea's "Drop" remove their own row, so the keyboard moves to that list's
// heading. A refusal and a change that keeps the row leave the keyboard alone.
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
const WITH: Plan = {
  goals: [goal('g1', 'Live board'), goal('g2', 'Run records')],
  ideas: [idea('i1', 'Dark icons'), idea('i2', 'Weekly summary')],
  projects: [{ id: 'p1', name: 'Notch' }],
};
const done = (plain: string) => ({ changeId: 'c1', note: { code: 'changed', tech: `tech: ${plain}`, plain } });

async function plan(t: TestContext) {
  const router = createMemoryRouter([{ path: '*', element: createElement(PlanScreen) }], { initialEntries: ['/plan'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  let now = WITH;
  m.net.on('GET /api/plan', () => now);
  m.net.on('GET /api/queue', () => ({ tasks: [] }));
  openStream();
  const reread = async () => {
    await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic: 'plan' }) }); });
    await m.settle();
  };
  await reread();
  const root = m.box as Node_;
  const labelled = (label: string) => find(root, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label);
  const click = async (button: Node_) => { await press(button); await m.settle(); };
  /** The server's answer: the change is made, and the next read no longer has what was removed. */
  const answers = (route: string, next: Plan) => m.net.on(route, () => { now = next; return done('Changed.'); });
  return { ...m, root, labelled, click, answers, reread };
}

const active = () => (globalThis as any).document.activeElement as Node_ | null;
const onHeading = (words: string) => active()?.nodeName === 'H2' && active()!.textContent === words;

for (const [label, state] of [['Mark done: Live board', 'done'], ['Drop: Live board', 'dropped']]) {
  test(`after "${label}" the keyboard is on the goals heading`, async (t) => {
    const m = await plan(t);
    m.answers('PATCH /api/goals/g1', { ...WITH, goals: [goal('g2', 'Run records')] });
    await m.click(m.labelled(label)!);
    await m.reread();
    assert.deepEqual(m.net.sent.filter((s) => s.method === 'PATCH').map((s) => s.body), [{ state }]);
    assert.equal(m.labelled(label), undefined, 'the row is gone');
    assert.ok(onHeading('Goals, in order'), 'the goals heading has the keyboard');
    assert.equal(active()!.attributes.tabindex, '-1', 'the heading is not a tab stop');
  });
}

test('after an idea is dropped the keyboard is on the ideas heading', async (t) => {
  const m = await plan(t);
  m.answers('POST /api/ideas/i1/drop', { ...WITH, ideas: [idea('i2', 'Weekly summary')] });
  await m.click(byText(m.root, 'button', 'Drop')!);
  await m.reread();
  assert.equal(m.view().includes('Dark icons'), false, 'the row is gone');
  assert.ok(onHeading('Ideas'), 'the ideas heading has the keyboard');
});

test('a refused "Mark done" does not move the keyboard to the heading', async (t) => {
  const m = await plan(t);
  m.net.on('PATCH /api/goals/g1', () => json(400, { error: 'That goal is already closed.' }));
  await m.click(m.labelled('Mark done: Live board')!);
  assert.ok(m.view().includes('That goal is already closed.'));
  assert.equal(onHeading('Goals, in order'), false);
});

test('"Move down" does not move the keyboard to the heading', async (t) => {
  const m = await plan(t);
  m.answers('POST /api/goals/g1/move', { ...WITH, goals: [goal('g2', 'Run records'), goal('g1', 'Live board')] });
  await m.click(m.labelled('Move down: Live board')!);
  await m.reread();
  assert.equal(m.net.sent.filter((s) => s.method === 'POST').length, 1);
  assert.equal(onHeading('Goals, in order'), false);
});
