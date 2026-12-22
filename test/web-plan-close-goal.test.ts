// Plan: "Mark done" and "Drop" beside each goal. Each sends one PATCH with a state and offers Undo; a refusal is a bad
// toast and the buttons work again; without onClose no such buttons are drawn.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, eventSources, find, json, mount, press } from './helpers/web-harness.ts';
import type { Plan } from '../shared/plan.ts';

const { PlanScreen } = await import('../web/src/screens/plan/PlanScreen.tsx');
const { PlanLists } = await import('../web/src/screens/plan/PlanLists.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');

const goal = (id: string, title: string) => ({ id, title, project: 'Notch', progress: { tech: '1/4 tasks merged', plain: '1 of 4 tasks merged' }, merged: 1, total: 4 });
const WITH: Plan = { goals: [goal('g1', 'Live board'), goal('g/2', 'Run records')], ideas: [], projects: [{ id: 'p1', name: 'Notch' }] };
const done = (changeId: string | null, plain: string) => ({ changeId, note: { code: 'goal_closed', tech: `tech: ${plain}`, plain } });

async function plan(t: TestContext) {
  const router = createMemoryRouter([{ path: '*', element: createElement(PlanScreen) }], { initialEntries: ['/plan'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  m.net.on('GET /api/plan', () => WITH);
  m.net.on('GET /api/queue', () => ({ tasks: [] }));
  openStream();
  await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic: 'plan' }) }); });
  await m.settle();
  const labelled = (label: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label);
  const patches = () => m.net.sent.filter((s) => s.method === 'PATCH').map((s) => [s.path, s.body]);
  return { ...m, labelled, patches, button: (l: string) => byText(m.box, 'button', l) };
}

test('Mark done and Drop send the state, show the plain note and Undo posts the undo', async (t) => {
  const m = await plan(t);
  m.net.on('PATCH /api/goals/g1', () => done('c1', 'Goal marked done.'));
  m.net.on('PATCH /api/goals/g%2F2', () => done('c2', 'Goal dropped.'));
  await press(m.labelled('Mark done: Live board')!); await m.settle();
  await press(m.labelled('Drop: Run records')!); await m.settle();
  assert.deepEqual(m.patches(), [['/api/goals/g1', { state: 'done' }], ['/api/goals/g%2F2', { state: 'dropped' }]]);
  assert.match(m.view(), /Goal marked done\./);
  m.net.on('POST /api/undo/c1', () => ({ ok: true, changeId: 'c3' }));
  await press(m.button('Undo')!); await m.settle();
  assert.ok(m.net.sent.some((s) => s.method === 'POST' && s.path === '/api/undo/c1'));
});

test('a refusal shows its sentence and the buttons work again', async (t) => {
  const m = await plan(t);
  const why = 'That goal is already closed.';
  m.net.on('PATCH /api/goals/g1', () => json(400, { error: why }));
  await press(m.labelled('Mark done: Live board')!); await m.settle();
  assert.ok(m.view().includes(why));
  assert.equal(m.labelled('Mark done: Live board')!.attributes.disabled, undefined);
});

test('every new button is a 44 px target and PlanLists without onClose draws none', async (t) => {
  const m = await plan(t);
  for (const l of ['Mark done: Live board', 'Drop: Live board', 'Mark done: Run records', 'Drop: Run records']) {
    assert.match(m.labelled(l)!.attributes.class, /\bmin-h-target\b/);
    assert.equal(m.labelled(l)!.attributes['data-variant'], 'plain');
  }
  const x = async () => done(null, 'x');
  const bare = await mount(t, () => createElement(PlanLists, { goals: WITH.goals, queue: [], ideas: [], projects: [], onMove: x, onTop: x, onShape: x, onDrop: x, onUndo: async () => ({}) }));
  assert.equal(bare.view().includes('Mark done'), false);
});
