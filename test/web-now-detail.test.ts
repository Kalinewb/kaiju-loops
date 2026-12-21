// Pressing a card on Now opens its detail, read from the server: the title, the five steps and the plain status; Move to
// top sends the request and offers Undo; and no control is drawn for an action nothing answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { Fragment } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, fireWindow, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import type { Mode } from '../shared/api.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const midnight = () => new Date().setHours(0, 0, 0, 0);
const w = (tech: string, plain: string) => ({ tech, plain });
const none = w('none', 'None.');
const board: NowAnswer = {
  projects: 1, since: midnight(),
  cards: [
    { id: 'N-1', stage: 'ready', priority: 'high', title: 'Now playing', projectName: 'Notch', status: w('waiting to start', 'Waiting for its turn.') },
    { id: 'N-3', stage: 'merged', priority: 'low', title: 'Keyboard cursor', projectName: 'Notch', status: w('merged 0123', 'Now part of the project.'), mergedAt: midnight() },
  ],
  red: [], moves: [],
  figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 1 },
};
const detail = (more: Partial<TaskDetail> = {}): TaskDetail => ({
  id: 'N-1', stage: 'ready', priority: 'high', title: 'Now playing', projectName: 'Notch',
  status: w('waiting to start', 'Waiting for its turn.'), attempts: [{ n: 1, text: w('Attempt 1 · exit 1', 'Attempt 1 · the tests did not pass.') }],
  assignees: [{ value: 'auto', label: w('Automatic', 'Automatic (the lead decides)') }], assigned: 'auto',
  reason: w('not assigned yet', 'Nobody has this task yet.'), ...more,
});

async function open(t: TestContext, o: { mode?: Mode; top?: Response | object } = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  m.net.on(`GET /api/now?since=${midnight()}`, () => board);
  m.net.on('GET /api/tasks/N-1', () => detail());
  m.net.on('GET /api/tasks/N-3', () => detail({ id: 'N-3', stage: 'merged', title: 'Keyboard cursor', status: w('merged 0123', 'Now part of the project.'), attempts: [] }));
  m.net.on('GET /api/tasks/N-404', () => json(404, { error: 'That task is not there any more.' }));
  m.net.on('POST /api/tasks/N-1/top', () => o.top ?? new Response(JSON.stringify({ changeId: 'c1', note: w('first', 'It is now first in the queue.') }), { status: 200, headers: { 'x-change-id': 'c1' } }));
  m.net.on('POST /api/undo/c1', () => ({ ok: true, changeId: 'c2' }));
  m.net.on('POST /api/feedback', () => new Response(JSON.stringify({ id: 'f1', text: 'Saved as a lesson: the team keeps doing this.' }), { status: 201, headers: { 'x-change-id': 'c3' } }));
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'guided' }));
  await m.settle();
  // The first read ran before the answers above were in place.
  await act(async () => { const { refreshAll } = await import('../web/src/lib/resource.ts'); refreshAll(); });
  await m.settle();
  return m;
}
const card = (m: { box: Node_ }, title: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes(title))!;
const button = (m: { box: Node_ }, label: string) => byText(m.box, 'button', label);
const panel = (m: { box: Node_ }) => (m.box.all() as Node_[]).find((n) => n.attributes.role === 'dialog');

test('pressing a card opens its detail: the title, the five steps and the plain status, read from the server', async (t) => {
  const m = await open(t);
  assert.equal(panel(m), undefined);
  await press(card(m, 'Now playing')); await m.settle();
  const p = panel(m)!;
  assert.ok(p, 'the panel is open');
  assert.equal(p.attributes['aria-label'], 'Now playing');
  assert.ok(m.net.sent.some((s) => s.method === 'GET' && s.path === '/api/tasks/N-1'));
  const steps = (p.all() as Node_[]).filter((n) => n.nodeName === 'LI' && n.attributes['aria-current'] !== undefined || n.nodeName === 'LI' && /^(Ready|Building|Tests|Review|Merged)/.test(n.textContent));
  assert.deepEqual(steps.map((s) => s.textContent.replace(/(Done|Now)$/, '')), ['Ready', 'Building', 'Tests', 'Review', 'Merged']);
  assert.equal(steps.filter((s) => s.attributes['aria-current'] === 'step').map((s) => s.textContent)[0], 'ReadyNow');
  assert.match(p.textContent, /Waiting for its turn\./);
  assert.match(p.textContent, /the tests did not pass/);
  assert.equal(p.textContent.includes('N-1'), false, 'Simple mode shows no ids');
  assert.equal(m.net.sent.some((s) => s.method !== 'GET'), false, 'opening changes nothing');
});

test('Close and Escape close it and the keyboard goes back to the card', async (t) => {
  const m = await open(t);
  const c = card(m, 'Now playing');
  await press(c); await m.settle();
  await press(button(m, 'Close')); await m.settle();
  assert.equal(panel(m), undefined);
  assert.ok((globalThis as any).document.activeElement === c, 'the card has the keyboard again');
  await press(c); await m.settle();
  assert.ok(panel(m));
  await act(async () => { fireWindow('keydown', { key: 'Escape', repeat: false, isComposing: false, stopPropagation() {}, preventDefault() {} }); });
  await m.settle();
  assert.equal(panel(m), undefined);
  assert.ok((globalThis as any).document.activeElement === c, 'the card has the keyboard again after Escape');
});

test('Move to top sends the request and offers Undo, and Undo takes it back', async (t) => {
  const m = await open(t);
  await press(card(m, 'Now playing')); await m.settle();
  await press(button(m, 'Move to top')); await m.settle();
  assert.deepEqual(m.net.sent.filter((s) => s.method === 'POST').map((s) => s.path), ['/api/tasks/N-1/top']);
  assert.match(m.view(), /It is now first in the queue\./);
  await press(button(m, 'Undo')); await m.settle();
  assert.ok(m.net.sent.some((s) => s.method === 'POST' && s.path === '/api/undo/c1'));
});

test('a refused Move to top says why and offers no Undo', async (t) => {
  const m = await open(t, { top: json(409, { error: 'That task is not waiting in the queue.' }) });
  await press(card(m, 'Now playing')); await m.settle();
  await press(button(m, 'Move to top')); await m.settle();
  assert.match(m.view(), /That task is not waiting in the queue\./);
  assert.equal(button(m, 'Undo'), undefined);
});

test('no log button while no action is given; a merged task offers Good and Bad, never Move to top', async (t) => {
  const m = await open(t);
  await press(card(m, 'Now playing')); await m.settle();
  for (const label of ['Open the log', 'Good', 'Bad']) assert.equal(button(m, label), undefined, label);
  const inPanel = (tag: string) => (panel(m)!.all() as Node_[]).filter((n) => n.nodeName === tag);
  assert.equal(inPanel('SELECT').length, 1, 'a ready task can be given to someone');
  assert.deepEqual(inPanel('OPTION').map((n) => n.textContent), ['Automatic (the lead decides)']);
  assert.match(panel(m)!.textContent, /Automatic \(the lead decides\)/);
  await press(button(m, 'Close')); await m.settle();
  await press(card(m, 'Keyboard cursor')); await m.settle();
  assert.equal(button(m, 'Stop'), undefined, 'a merged task takes no Stop');
  assert.equal(button(m, 'Give a hint'), undefined, 'a merged task takes no hint');
  assert.equal(button(m, 'Move to top'), undefined);
  assert.ok(button(m, 'Good') && button(m, 'Bad'));
  assert.equal(inPanel('SELECT').length, 0, 'a merged task has no select');
  assert.match(panel(m)!.textContent, /Assigned toAutomatic \(the lead decides\)/);
});

test('Good sends feedback about that task and offers Undo', async (t) => {
  const m = await open(t);
  await press(card(m, 'Keyboard cursor')); await m.settle();
  await press(button(m, 'Good')); await m.settle();
  const sent = m.net.sent.find((s) => s.method === 'POST' && s.path === '/api/feedback')!;
  assert.deepEqual(sent.body, { verdict: 'good', about: { kind: 'task', id: 'N-3' } });
  assert.match(m.view(), /Saved as a lesson/);
  assert.ok(button(m, 'Undo'));
});

test('a task that is gone says so and leaves no panel open', async (t) => {
  const m = await open(t);
  m.net.on(`GET /api/now?since=${midnight()}`, () => ({ ...board, cards: [{ ...board.cards[0]!, id: 'N-404' }] }));
  await act(async () => { const { refreshAll } = await import('../web/src/lib/resource.ts'); refreshAll(); });
  await m.settle();
  await press(card(m, 'Now playing')); await m.settle();
  assert.equal(panel(m), undefined);
  assert.match(m.view(), /That task is not there any more\./);
});
