// "Open the log" on a card's detail reads the newest job's log and shows it under the actions, as Advanced sees it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, Fragment } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { TaskDetail } from '../shared/task-detail.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const midnight = () => new Date().setHours(0, 0, 0, 0);
const w = (tech: string, plain: string) => ({ tech, plain });
const none = w('none', 'None.');
const board: NowAnswer = {
  projects: 1, since: midnight(),
  cards: [{ id: 'N-1', stage: 'ready', priority: 'high', title: 'Now playing', projectName: 'Notch', status: w('waiting to start', 'Waiting for its turn.') }],
  red: [], moves: [],
  figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 },
};
const detail = (more: Partial<TaskDetail> = {}): TaskDetail => ({
  id: 'N-1', stage: 'ready', priority: 'high', title: 'Now playing', projectName: 'Notch',
  status: w('waiting to start', 'Waiting for its turn.'), attempts: [],
  assignees: [{ value: 'auto', label: w('Automatic', 'Automatic (the lead decides)') }], assigned: 'auto',
  reason: w('not assigned yet', 'Nobody has this task yet.'), ...more,
});

async function open(t: TestContext, d: TaskDetail, log?: () => Response | object) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  m.net.on(`GET /api/now?since=${midnight()}`, () => board);
  m.net.on('GET /api/tasks/N-1', () => d);
  if (log) m.net.on('GET /api/jobs/j1/log', log);
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: 'advanced', setup: 'guided' }));
  await m.settle();
  await act(async () => { const { refreshAll } = await import('../web/src/lib/resource.ts'); refreshAll(); });
  await m.settle();
  await press(find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes('Now playing')));
  await m.settle();
  return m;
}
const button = (m: { box: Node_ }, label: string) => byText(m.box, 'button', label);
const said = (m: { box: Node_ }, s: string) => m.box.textContent.includes(s);

test('no Open the log button while the detail has no logJob', async (t) => {
  const m = await open(t, detail());
  assert.ok(!button(m, 'Open the log'));
});

test('Open the log reads the newest job and shows its text; Close hides it', async (t) => {
  const m = await open(t, detail({ logJob: 'j1' }), () => ({ text: 'line one\nline two', from: 0, size: 17, done: true }));
  assert.ok(!said(m, 'line one'));
  await press(button(m, 'Open the log'));
  await m.settle();
  assert.ok(m.net.sent.some((s) => s.method === 'GET' && s.path === '/api/jobs/j1/log'));
  assert.ok(said(m, 'line one'));
  assert.ok(!said(m, 'Only the end'));
  assert.ok(!said(m, 'still running'));
  await press(button(m, 'Close'));
  await m.settle();
  assert.ok(!said(m, 'line one'));
});

test('an empty log says nothing has been sent yet; a partial one says only the end is shown; a running one says so', async (t) => {
  const a = await open(t, detail({ logJob: 'j1' }), () => ({ text: '', from: 0, size: 0, done: false }));
  await press(button(a, 'Open the log'));
  await a.settle();
  assert.ok(said(a, 'Nothing has been sent from the machine yet.'));
  assert.ok(said(a, 'The attempt is still running: press Open the log again to read more.'));
});

test('a long log says only the end is shown', async (t) => {
  const m = await open(t, detail({ logJob: 'j1' }), () => ({ text: 'tail', from: 500, size: 504, done: true }));
  await press(button(m, 'Open the log'));
  await m.settle();
  assert.ok(said(m, 'Only the end of the log is shown.'));
  assert.ok(said(m, 'tail'));
});

test('a refused read shows the server\'s sentence and Try again reads again', async (t) => {
  let n = 0;
  const m = await open(t, detail({ logJob: 'j1' }), () => (n++ === 0 ? json(404, { error: 'That attempt is not there any more.' }) : { text: 'back', from: 0, size: 4, done: true }));
  await press(button(m, 'Open the log'));
  await m.settle();
  assert.ok(said(m, 'That attempt is not there any more.'));
  await press(button(m, 'Try again'));
  await m.settle();
  assert.ok(said(m, 'back'));
  assert.ok(!said(m, 'not there any more'));
});
