// Plan: "Add a goal" under the goals. One labelled input and a plain button, in the lists and in the empty state; adding
// posts the typed title once, offers Undo with the server's note, a blank title posts nothing, and a refusal shows the
// server's sentence. No dialog opens and the button is not filled (the screen keeps its one filled button).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, dialogs, eventSources, filled, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { Plan } from '../shared/plan.ts';

const { PlanScreen } = await import('../web/src/screens/plan/PlanScreen.tsx');
const { PlanLists } = await import('../web/src/screens/plan/PlanLists.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');

const LABEL = 'What should the loops work towards?';
const goal = (id: string, title: string) => ({ id, title, project: 'Notch', progress: { tech: '1/4 tasks merged', plain: '1 of 4 tasks merged' }, merged: 1, total: 4 });
const WITH: Plan = { goals: [goal('g1', 'Live board')], ideas: [{ id: 'i1', text: 'Team presets', project: 'Notch', projectId: 'p1', state: 'new', status: null }], projects: [{ id: 'p1', name: 'Notch' }] };
const NONE: Plan = { goals: [], ideas: [], projects: [] };
const done = (changeId: string | null, plain: string) => ({ changeId, note: { code: 'goal_added', tech: `tech: ${plain}`, plain } });

async function plan(t: TestContext, data: Plan) {
  const router = createMemoryRouter([{ path: '*', element: createElement(PlanScreen) }], { initialEntries: ['/plan'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  m.net.on('GET /api/plan', () => data);
  m.net.on('GET /api/queue', () => ({ tasks: [] }));
  openStream();
  await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic: 'plan' }) }); });
  await m.settle();
  const input = () => find(m.box, (n) => n.nodeName === 'INPUT') as Node_;
  const button = (label: string) => byText(m.box, 'button', label);
  const type = (value: string) => act(async () => { props(input()).onChange({ target: { value }, currentTarget: { value } }); });
  const submit = () => act(async () => { props(find(m.box, (n) => n.nodeName === 'FORM')!).onSubmit({ preventDefault() {} }); });
  const posts = () => m.net.sent.filter((s) => s.method === 'POST').map((s) => [s.path, s.body]);
  return { ...m, input, button, type, submit, posts };
}

test('the input and the button are there with goals, and with empty lists', async (t) => {
  for (const data of [WITH, NONE]) {
    const m = await plan(t, data);
    assert.ok(m.view().includes(LABEL), 'the question');
    assert.ok(m.input(), 'the input');
    assert.ok(m.button('Add a goal'), 'the button');
    assert.equal(m.button('Add a goal')!.attributes['data-variant'], 'plain');
  }
});

// The fake DOM does not turn a press on a submit button into a submit, so the form's own submit is fired.
test('adding posts the typed title once, empties the input and offers Undo with the server\'s note', async (t) => {
  const m = await plan(t, WITH);
  m.net.on('POST /api/goals', () => done('c1', 'Goal added.'));
  await m.type('  Run records  ');
  await m.submit(); await m.settle();
  assert.deepEqual(m.posts(), [['/api/goals', { title: 'Run records' }]]);
  assert.match(m.view(), /Goal added\./);
  assert.equal(props(m.input()).value, '');
  assert.equal(dialogs(m.box).length, 0);
  assert.deepEqual(filled(m.box).map((n) => n.textContent.trim()), ['Shape it'], 'the screen keeps its one filled button');
  m.net.on('POST /api/undo/c1', () => ({ ok: true, changeId: 'c2' }));
  await press(m.button('Undo')); await m.settle();
  assert.deepEqual(m.posts()[1], ['/api/undo/c1', {}]);
  assert.match(m.view(), /Undone\./);
});

test('Enter adds too, also on a fresh install with nothing yet', async (t) => {
  const m = await plan(t, NONE);
  m.net.on('POST /api/goals', () => done('c3', 'Goal added.'));
  await m.type('First goal');
  await m.submit(); await m.settle();
  assert.deepEqual(m.posts(), [['/api/goals', { title: 'First goal' }]]);
  assert.match(m.view(), /Goal added\./);
  assert.equal(dialogs(m.box).length, 0);
});

test('a blank title posts nothing', async (t) => {
  const m = await plan(t, WITH);
  await m.submit(); await m.settle();
  await m.type('   ');
  await m.submit(); await m.settle();
  assert.deepEqual(m.posts(), []);
});

test('a refusal shows the server\'s sentence, no Undo, and keeps what was typed', async (t) => {
  const m = await plan(t, WITH);
  const why = 'A goal needs a title of 1 to 200 characters.';
  m.net.on('POST /api/goals', () => json(400, { error: why }));
  await m.type('x');
  await m.submit(); await m.settle();
  assert.ok(m.view().includes(why));
  assert.equal(m.button('Undo'), undefined);
  assert.equal(props(m.input()).value, 'x');
  assert.equal(dialogs(m.box).length, 0);
});

test('PlanLists draws nothing new when no way to add is given', async (t) => {
  const m = await mount(t, () => createElement(PlanLists, { goals: WITH.goals, queue: [], ideas: [], projects: [], onMove: async () => done(null, 'x'), onTop: async () => done(null, 'x'), onShape: async () => done(null, 'x'), onDrop: async () => done(null, 'x'), onUndo: async () => ({}) }));
  assert.equal(m.view().includes(LABEL), false);
  assert.equal(byText(m.box, 'button', 'Add a goal'), undefined);
});
