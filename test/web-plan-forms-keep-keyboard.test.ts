// Plan: renaming a goal, adding one and a refused change keep the keyboard where the person was. A button that sends a
// form stays reachable while it is on its way.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, eventSources, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { Plan } from '../shared/plan.ts';

const { PlanScreen } = await import('../web/src/screens/plan/PlanScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');

const goal = (id: string, title: string) => ({ id, title, project: 'Notch', progress: { tech: '1/4 tasks merged', plain: '1 of 4 tasks merged' }, merged: 1, total: 4 });
const WITH: Plan = {
  goals: [goal('g1', 'Live board'), goal('g2', 'Run records')],
  ideas: [{ id: 'i1', text: 'Dark icons', project: 'Notch', projectId: 'p1', state: 'new', status: null }],
  projects: [{ id: 'p1', name: 'Notch' }],
};
const done = { changeId: 'c1', note: { code: 'changed', tech: 'tech: Changed.', plain: 'Changed.' } };
const LABEL = 'What should the loops work towards?';
const WHY = 'That cannot be done now.';

async function plan(t: TestContext) {
  const router = createMemoryRouter([{ path: '*', element: createElement(PlanScreen) }], { initialEntries: ['/plan'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  let now = WITH;
  m.net.on('GET /api/plan', () => now);
  m.net.on('GET /api/queue', () => ({ tasks: [] }));
  openStream();
  const reread = async (next: Plan = now) => {
    now = next;
    await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic: 'plan' }) }); });
    await m.settle();
  };
  await reread();
  const root = m.box as Node_;
  const labelled = (label: string) => find(root, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label)!;
  const button = (words: string) => byText(root, 'button', words)!;
  const formWith = (words: string) => find(root, (n) => n.nodeName === 'FORM' && n.textContent.includes(words));
  const field = (words: string) => (formWith(words)!.all() as Node_[]).find((n) => n.nodeName === 'INPUT')!;
  const type = (words: string, value: string) => act(async () => { props(field(words)).onChange({ target: { value } }); });
  /** Presses a form's submit button, as a browser does: the keyboard is on it and the form is sent. */
  const send = async (words: string) => {
    await act(async () => { const b = button(words); b.focus(); props(b.closest('form')).onSubmit({ preventDefault() {} }); });
  };
  /** Holds the answer of a request until it is given. */
  const hold = (key: string) => {
    let give!: (r: Response) => void;
    const answer = new Promise<Response>((r) => { give = r; });
    m.net.on(key, () => answer);
    return async (status: number, body: unknown) => { await act(async () => { give(json(status, body)); }); await m.settle(); };
  };
  const sent = () => m.net.sent.filter((s) => s.method !== 'GET').length;
  /** A press on a button that is switched off while its request runs: a browser drops the keyboard from it. */
  const pressAndDrop = async (b: Node_) => {
    await act(async () => { b.focus(); props(b).onClick({ currentTarget: b }); (globalThis as any).document.activeElement = null; });
  };
  return { ...m, root, labelled, button, formWith, field, type, send, hold, sent, reread, pressAndDrop };
}

const active = () => (globalThis as any).document.activeElement as Node_ | null;

async function renaming(t: TestContext) {
  const m = await plan(t);
  await press(m.labelled('Rename: Run records'));
  return m;
}

test('opening Rename puts the keyboard in the field, also when pressed again', async (t) => {
  const m = await renaming(t);
  assert.ok(active() === m.field('New name'));
  await press(m.labelled('Rename: Run records'));
  assert.ok(active() === m.field('New name'));
  await press(m.labelled('Rename: Live board'));
  assert.ok(active() === m.field('New name'));
});

test('Cancel puts the keyboard on that goal\'s Rename button', async (t) => {
  const m = await renaming(t);
  await press(m.button('Cancel'));
  assert.equal(m.formWith('New name'), undefined);
  assert.ok(active() === m.labelled('Rename: Run records'));
});

test('an unchanged title puts the keyboard on that goal\'s Rename button', async (t) => {
  const m = await renaming(t);
  await m.send('Save');
  assert.equal(m.formWith('New name'), undefined);
  assert.equal(m.sent(), 0);
  assert.ok(active() === m.labelled('Rename: Run records'));
});

test('a save on its way is told, sends once, and a success puts the keyboard on Rename', async (t) => {
  const m = await renaming(t);
  const answer = m.hold('PATCH /api/goals/g2');
  await m.type('New name', 'Run history');
  await m.send('Save');
  assert.equal(m.button('Save').attributes['aria-disabled'], 'true');
  assert.equal(props(m.button('Save')).disabled, undefined);
  assert.ok(m.view().includes('Saving…'));
  await m.send('Save');
  assert.equal(m.sent(), 1);
  await answer(200, done);
  assert.equal(m.formWith('New name'), undefined);
  assert.equal(m.view().includes('Saving…'), false);
  assert.ok(active() === m.labelled('Rename: Run records'));
});

test('a refused save keeps the form, the text and the keyboard', async (t) => {
  const m = await renaming(t);
  const answer = m.hold('PATCH /api/goals/g2');
  await m.type('New name', 'Run history');
  await m.send('Save');
  await answer(400, { error: WHY });
  assert.ok(m.view().includes(WHY));
  assert.equal(props(m.field('New name')).value, 'Run history');
  assert.equal(props(m.button('Save')).disabled, undefined);
  assert.equal(m.button('Save').attributes['aria-disabled'], undefined);
  assert.ok(active() === m.button('Save'));
});

test('a keyboard moved while a rename is on its way stays there', async (t) => {
  const m = await renaming(t);
  const answer = m.hold('PATCH /api/goals/g2');
  await m.type('New name', 'Run history');
  await m.send('Save');
  const other = m.labelled('Rename: Live board');
  other.focus();
  await answer(200, done);
  assert.equal(m.formWith('New name'), undefined);
  assert.ok(active() === other);
});

test('an add on its way is told, keeps the keyboard and sends once', async (t) => {
  const m = await plan(t);
  const answer = m.hold('POST /api/goals');
  await m.type(LABEL, 'Offline use');
  await m.send('Add a goal');
  const add = m.button('Add a goal');
  assert.equal(add.attributes['aria-disabled'], 'true');
  assert.equal(props(add).disabled, undefined);
  assert.ok(m.view().includes('Saving…'));
  await m.send('Add a goal');
  assert.equal(m.sent(), 1);
  await answer(400, { error: WHY });
  assert.equal(m.view().includes('Saving…'), false);
  assert.ok(active() === add);
});

const REFUSED = [
  ['Mark done: Live board', 'PATCH /api/goals/g1'],
  ['Drop: Live board', 'PATCH /api/goals/g1'],
  ['Shape it: Dark icons', 'POST /api/ideas/i1/shape'],
  ['Drop: Dark icons', 'POST /api/ideas/i1/drop'],
] as const;

for (const [label, route] of REFUSED) {
  test(`a refused "${label}" gives the keyboard back to the button`, async (t) => {
    const m = await plan(t);
    m.net.on(route, () => json(400, { error: WHY }));
    await m.pressAndDrop(m.labelled(label));
    await m.settle();
    assert.ok(m.view().includes(WHY));
    assert.ok(active() === m.labelled(label));
  });

  test(`a keyboard moved during a refused "${label}" stays there`, async (t) => {
    const m = await plan(t);
    const answer = m.hold(route);
    await m.pressAndDrop(m.labelled(label));
    const other = m.labelled('Rename: Run records');
    other.focus();
    await answer(400, { error: WHY });
    assert.ok(active() === other);
  });
}

for (const [label, next, same] of [
  ['Drop: Live board', { ...WITH, goals: [WITH.goals[1]] }, 'Drop: Run records'],
  ['Drop: Dark icons', { ...WITH, ideas: [{ ...WITH.ideas[0], id: 'i2', text: 'Weekly summary' }] }, 'Drop: Weekly summary'],
] as [string, Plan, string][]) {
  test(`when the list read after "${label}" no longer has it, the keyboard is not on another one's button`, async (t) => {
    const m = await plan(t);
    m.net.on(label === 'Drop: Live board' ? 'PATCH /api/goals/g1' : 'POST /api/ideas/i1/drop', () => json(400, { error: WHY }));
    await m.pressAndDrop(m.labelled(label));
    await m.settle();
    const pressed = active();
    await m.reread(next);
    assert.ok(m.labelled(same) !== pressed, 'the other row has its own button');
    assert.equal(pressed!.isConnected, false);
  });
}
