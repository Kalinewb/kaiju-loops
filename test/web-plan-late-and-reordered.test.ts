// Plan: a queue read again in another order leaves the keyboard on the "Top" of the same task, and the late answer of a
// rename closes only the form it was sent from, without taking the keyboard from a newer one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { Plan, QueueTask } from '../shared/plan.ts';

const { PlanScreen } = await import('../web/src/screens/plan/PlanScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { refreshAll } = await import('../web/src/lib/resource.ts');

const goal = (id: string, title: string) => ({ id, title, project: 'Notch', progress: { tech: '1/4 tasks merged', plain: '1 of 4 tasks merged' }, merged: 1, total: 4 });
const PLAN: Plan = { goals: ['Live board', 'Run records', 'Three', 'Four', 'Five', 'Six'].map((title, i) => goal(`g${i + 1}`, title)), ideas: [], projects: [{ id: 'p1', name: 'Notch' }] };
const task = (id: string, title: string): QueueTask => ({ id, title, project: 'Notch', priority: 'medium', why: null });
const A = task('a', 'Sign in');
const B = task('b', 'Sign out');
const C = task('c', 'Reset the password');
const D = task('d', 'Delete the account');
const done = { changeId: 'c1', note: { code: 'goal_renamed', tech: 'tech: Goal renamed.', plain: 'Goal renamed.' } };
const WHY = 'That cannot be done now.';

/** As in a browser: what has the keyboard loses it to the page body when it leaves the page. The harness keeps it. */
function loseKeyboardWithNode(t: TestContext, doc: any) {
  let at: Node_ | null = doc.activeElement;
  Object.defineProperty(doc, 'activeElement', { configurable: true, get: () => (at?.isConnected ? at : doc.body), set: (n) => { at = n; } });
  t.after(() => Object.defineProperty(doc, 'activeElement', { configurable: true, writable: true, enumerable: true, value: null }));
}

async function plan(t: TestContext, saved: Record<string, string> = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(PlanScreen) }], { initialEntries: ['/plan'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { saved });
  const doc = m.box.ownerDocument as any;
  loseKeyboardWithNode(t, doc);
  let tasks = [A, B, C, D];
  m.net.on('GET /api/plan', () => PLAN);
  m.net.on('GET /api/queue', () => ({ tasks }));
  const reread = async (next: QueueTask[] = tasks) => {
    tasks = next;
    await act(async () => { refreshAll(); await new Promise((r) => setTimeout(r, 100)); });
    await m.settle();
  };
  await reread();
  const root = m.box as Node_;
  const all = () => root.all() as Node_[];
  const labelled = (label: string) => find(root, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label)!;
  const button = (words: string) => byText(root, 'button', words)!;
  const forms = () => all().filter((n) => n.nodeName === 'FORM' && n.textContent.includes('New name'));
  const input = () => (forms()[0]!.all() as Node_[]).find((n) => n.nodeName === 'INPUT')!;
  const type = (value: string) => act(async () => { props(input()).onChange({ target: { value } }); });
  const save = async () => { await act(async () => { const b = button('Save'); b.focus(); props(b.closest('form')).onSubmit({ preventDefault() {} }); }); };
  /** Holds the answer of a request until it is given. */
  const hold = (key: string) => {
    let give!: (r: Response) => void;
    const answer = new Promise<Response>((r) => { give = r; });
    m.net.on(key, () => answer);
    return async (status: number, body: unknown) => { await act(async () => { give(json(status, body)); }); await m.settle(); };
  };
  const active = () => doc.activeElement as Node_;
  /** The queue's rows as drawn: the number and the title. */
  const rows = () => (find(root, (n) => n.nodeName === 'UL' && n.attributes['aria-label'] === 'Queue')!.all() as Node_[])
    .filter((n) => n.nodeName === 'LI').map((li) => (li.all() as Node_[]).filter((n) => n.nodeName === 'SPAN' && n.attributes.class?.includes('figures') || n.nodeName === 'P').slice(0, 2).map((n) => n.textContent).join(' '));
  const undoNotes = () => all().filter((n) => n.nodeName === 'BUTTON' && n.textContent === 'Undo').length;
  return { ...m, doc, root, labelled, button, forms, input, type, save, hold, active, reread, rows, undoNotes };
}

test('a queue read again in another order leaves the keyboard on the "Top" of the same task', async (t) => {
  const m = await plan(t);
  const top = m.labelled('Top: Reset the password');
  top.focus();
  await m.reread([D, C, A, B]);
  assert.ok(m.active() === m.labelled('Top: Reset the password'));
  assert.deepEqual(m.rows(), ['1 Delete the account', '2 Reset the password', '3 Sign in', '4 Sign out']);
  m.net.on('POST /api/tasks/c/top', () => done);
  await press(m.active()); await m.settle();
  assert.deepEqual(m.net.sent.filter((s) => s.method === 'POST').map((s) => s.path), ['/api/tasks/c/top']);
});

test('when the task with the keyboard has left the queue, no other task\'s button has it', async (t) => {
  const m = await plan(t);
  m.labelled('Top: Reset the password').focus();
  await m.reread([A, B, D]);
  assert.ok(m.active() === m.doc.body);
});

async function sentAndCancelled(t: TestContext) {
  const m = await plan(t);
  const answer = m.hold('PATCH /api/goals/g2');
  await press(m.labelled('Rename: Run records'));
  await m.type('Run history');
  await m.save();
  await press(m.button('Cancel'));
  return { ...m, answer };
}

for (const [name, status, body] of [['a good answer', 200, done], ['a refusal', 400, { error: WHY }]] as const) {
  test(`${name} of an earlier opening leaves the form opened again on the same goal`, async (t) => {
    const m = await sentAndCancelled(t);
    await press(m.labelled('Rename: Run records'));
    await m.type('Run log');
    const input = m.input();
    await m.answer(status, body);
    assert.equal(m.forms().length, 1);
    assert.ok(m.input() === input);
    assert.equal(props(input).value, 'Run log');
    assert.ok(m.active() === input);
    assert.equal(m.undoNotes(), status === 200 ? 1 : 0);
    assert.equal(m.view().includes(WHY), status !== 200);
  });
}

test('a good answer leaves the form opened on another goal', async (t) => {
  const m = await sentAndCancelled(t);
  await press(m.labelled('Rename: Live board'));
  const input = m.input();
  await m.answer(200, done);
  assert.ok(m.input() === input);
  assert.ok(m.active() === input);
  assert.equal(m.undoNotes(), 1);
});

test('a good answer after Cancel leaves the keyboard alone', async (t) => {
  const m = await sentAndCancelled(t);
  m.doc.activeElement = null;
  await m.answer(200, done);
  assert.ok(m.active() === m.doc.body);
  assert.equal(m.undoNotes(), 1);
});

test('with nothing pressed in between, a good answer closes the form and the keyboard goes to "Rename"', async (t) => {
  const m = await plan(t);
  const answer = m.hold('PATCH /api/goals/g2');
  await press(m.labelled('Rename: Run records'));
  await m.type('Run history');
  await m.save();
  await answer(200, done);
  assert.equal(m.forms().length, 0);
  assert.ok(m.active() === m.labelled('Rename: Run records'));
});

test('on E-ink a good answer closes the form also while its page is not shown, and leaves the keyboard alone', async (t) => {
  const m = await plan(t, { 'vibmngr-appearance': 'eink' });
  const answer = m.hold('PATCH /api/goals/g2');
  await press(m.labelled('Rename: Run records'));
  await m.type('Run history');
  await m.save();
  await press(m.button('Next page'));
  assert.equal(m.forms().length, 0);
  const at = m.active();
  await answer(200, done);
  assert.ok(m.active() === at);
  await press(m.button('Previous page'));
  assert.equal(m.forms().length, 0);
});
