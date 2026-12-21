// The card detail's 'Give a hint': the button is on a ready card, sending posts the text to the hint route and offers Undo,
// a refusal shows the server's plain error, and a merged card has no hint button.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { Fragment } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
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
  assignees: [
    { value: 'auto', label: w('Automatic', 'Automatic (the lead decides)') },
    { value: 'person:ana', label: w('Ana · engineer', 'Ana') },
    { value: 'owner', label: w('Me: the loop leaves it alone', 'Me: the loop leaves it alone') },
  ], assigned: 'auto',
  reason: w('not assigned yet', 'Nobody has this task yet.'), ...more,
});

async function open(t: TestContext, o: { mode?: Mode; task?: Partial<TaskDetail>; hint?: () => Response } = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  m.net.on(`GET /api/now?since=${midnight()}`, () => board);
  m.net.on('GET /api/tasks/N-1', () => detail({ ...o.task }));
  m.net.on('GET /api/tasks/N-3', () => detail({ id: 'N-3', stage: 'merged', title: 'Keyboard cursor', assigned: 'person:ana', attempts: [] }));
  m.net.on('POST /api/tasks/N-1/hint', () => o.hint ? o.hint()
    : new Response(JSON.stringify({ changeId: 'c1', note: { code: 'hint_saved', ...w('hint saved', 'Hint saved. The next attempt at this task will read it.') } }), { status: 200, headers: { 'x-change-id': 'c1' } }));
  m.net.on('POST /api/undo/c1', () => ({ ok: true, changeId: 'c2' }));
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'guided' }));
  await m.settle();
  await act(async () => { const { refreshAll } = await import('../web/src/lib/resource.ts'); refreshAll(); });
  await m.settle();
  return m;
}
const card = (m: { box: Node_ }, title: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes(title))!;
const button = (m: { box: Node_ }, label: string) => byText(m.box, 'button', label);
const panel = (m: { box: Node_ }) => (m.box.all() as Node_[]).find((n) => n.attributes.role === 'dialog')!;
const input = (m: { box: Node_ }) => (panel(m).all() as Node_[]).find((n) => n.nodeName === 'INPUT')!;
const form = (m: { box: Node_ }) => (panel(m).all() as Node_[]).find((n) => n.nodeName === 'FORM')!;
const type = (n: Node_, value: string) => act(async () => { props(n).onChange({ target: { value }, currentTarget: { value } }); });
const submit = (n: Node_) => act(async () => { props(n).onSubmit({ preventDefault() {} }); });
const posts = (m: { net: { sent: { method: string; path: string; body: any }[] } }) => m.net.sent.filter((s) => s.method === 'POST');

async function send(m: Awaited<ReturnType<typeof open>>, text: string) {
  await press(card(m, 'Now playing')); await m.settle();
  await press(button(m, 'Give a hint')); await m.settle();
  await type(input(m), text);
  await submit(form(m)); await m.settle();
}

test('a ready card has a Give a hint button', async (t) => {
  const m = await open(t);
  await press(card(m, 'Now playing')); await m.settle();
  assert.ok(button(m, 'Give a hint'));
});

test('sending posts the text to the hint route, shows the note with Undo, and Undo posts the undo', async (t) => {
  const m = await open(t);
  await send(m, '  look at the parser  ');
  assert.deepEqual(posts(m).map((s) => [s.path, s.body]), [['/api/tasks/N-1/hint', { text: 'look at the parser' }]]);
  assert.match(m.view(), /Hint saved\. The next attempt at this task will read it\./);
  await press(button(m, 'Undo')); await m.settle();
  assert.deepEqual(posts(m).map((s) => s.path), ['/api/tasks/N-1/hint', '/api/undo/c1']);
});

test('a refusal shows the server\'s plain error and offers no Undo', async (t) => {
  const m = await open(t, { hint: () => json(400, { error: 'That hint is too long. Keep it under 1000 characters. Nothing was changed.' }) });
  await send(m, 'x');
  assert.match(m.view(), /That hint is too long/);
  assert.equal(button(m, 'Undo'), undefined);
});

test('a merged card has no hint button', async (t) => {
  const m = await open(t);
  await press(card(m, 'Keyboard cursor')); await m.settle();
  assert.equal(button(m, 'Give a hint'), undefined);
});
