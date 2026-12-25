// The hint form opens right under the panel's buttons, above the opened log, so a press is seen to do something
// however long the log is. Opening or closing the form leaves the log as it was.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, Fragment } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, mount, press, props } from './helpers/web-harness.ts';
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
  reason: w('not assigned yet', 'Nobody has this task yet.'), logJob: 'j1', ...more,
});
const accepted = () => new Response(JSON.stringify({ changeId: 'c1', note: { code: 'hint_saved', ...w('hint_saved', 'Hint saved.') } }), { status: 200, headers: { 'x-change-id': 'c1' } });

async function open(t: TestContext, o: { task?: TaskDetail; saved?: Record<string, string> } = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { saved: o.saved });
  m.net.on(`GET /api/now?since=${midnight()}`, () => board);
  m.net.on('GET /api/tasks/N-1', () => o.task ?? detail());
  m.net.on('GET /api/jobs/j1/log', () => ({ text: 'line one\nline two', from: 0, size: 17, done: true }));
  m.net.on('POST /api/tasks/N-1/hint', accepted);
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }));
  await m.settle();
  await act(async () => { const { refreshAll } = await import('../web/src/lib/resource.ts'); refreshAll(); });
  await m.settle();
  await press(find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes('Now playing')));
  await m.settle();
  return m;
}
type M = Awaited<ReturnType<typeof open>>;
const all = (node: Node_) => node.all() as Node_[];
const panel = (m: M) => all(m.box).find((n) => n.attributes.role === 'dialog')!;
const inPanel = (m: M, tag: string) => all(panel(m)).find((n) => n.nodeName === tag);
const button = (m: M, label: string) => byText(panel(m), 'button', label);
const theLog = (m: M) => all(panel(m)).find((n) => n.attributes['aria-label'] === 'The log');
const form = (m: M) => inPanel(m, 'FORM');
const click = async (m: M, label: string) => { await press(button(m, label)); await m.settle(); };
const openLog = async (m: M) => { await click(m, 'Open the log'); await click(m, 'Show technical detail'); };
const toggle = (m: M) => click(m, 'Give a hint');
const type = (m: M, v: string) => act(async () => { props(inPanel(m, 'INPUT')!).onChange({ target: { value: v } }); });
const value = (m: M) => props(inPanel(m, 'INPUT')!).value as string;
const logReads = (m: M) => m.net.sent.filter((s) => s.path === '/api/jobs/j1/log').length;

/** The row of buttons, then the form, then the log, in the order of the page. */
function inOrder(m: M) {
  const nodes = all(panel(m));
  const row = button(m, 'Open the log')!.parentNode as Node_;
  const at = [row, form(m)!, theLog(m)!].map((n) => nodes.indexOf(n));
  assert.ok(at.every((i) => i >= 0), 'buttons, form and log are all drawn');
  assert.deepEqual(at, [...at].sort((a, b) => a - b));
  const siblings = (row.parentNode as Node_).childNodes as Node_[];
  assert.equal(siblings[siblings.indexOf(row) + 1], form(m), 'the form is directly under the buttons');
}

test('with the log open, Give a hint draws the form between the buttons and the log', async (t) => {
  const m = await open(t);
  await openLog(m);
  await toggle(m);
  inOrder(m);
  assert.equal((globalThis.document.activeElement as unknown), button(m, 'Give a hint'), 'the keyboard stays on the button');
});

test('the same when the form was opened first and the log second', async (t) => {
  const m = await open(t);
  await toggle(m);
  await openLog(m);
  inOrder(m);
});

test('a hint kept from an earlier visit stands above the log', async (t) => {
  const m = await open(t, { saved: { 'vibmngr-draft-hints': JSON.stringify([['N-1', 'look at the clock']]) } });
  await openLog(m);
  assert.equal(value(m), 'look at the clock');
  inOrder(m);
});

test('opening and closing the form reads no log again and keeps the same text element, still shown', async (t) => {
  const m = await open(t);
  await openLog(m);
  const before = inPanel(m, 'PRE')!;
  await toggle(m);
  assert.equal(inPanel(m, 'PRE'), before);
  await toggle(m);
  assert.ok(!form(m));
  assert.equal(inPanel(m, 'PRE'), before);
  assert.ok(button(m, 'Hide technical detail'));
  assert.equal(logReads(m), 1);
});

test('typed words stay while the log is opened and closed', async (t) => {
  const m = await open(t);
  await toggle(m);
  await type(m, 'try the other file');
  await openLog(m);
  assert.equal(value(m), 'try the other file');
  await press(byText(theLog(m)!, 'button', 'Close'));
  await m.settle();
  assert.ok(!theLog(m));
  assert.equal(value(m), 'try the other file');
});

test('a sent hint closes the form and leaves the log open', async (t) => {
  const m = await open(t);
  await openLog(m);
  const before = inPanel(m, 'PRE')!;
  await toggle(m);
  await type(m, 'try the other file');
  await act(async () => { props(form(m)!).onSubmit({ preventDefault() {} }); });
  await m.settle();
  assert.ok(m.net.sent.some((s) => s.method === 'POST' && s.path === '/api/tasks/N-1/hint'));
  assert.ok(!form(m));
  assert.equal(inPanel(m, 'PRE'), before);
  assert.equal(logReads(m), 1);
});

test('without a log and without a form, the panel ends with its buttons', async (t) => {
  const m = await open(t);
  assert.ok(!form(m));
  assert.ok(!theLog(m));
  const row = button(m, 'Open the log')!.parentNode as Node_;
  const siblings = (row.parentNode as Node_).childNodes as Node_[];
  assert.equal(siblings.at(-1), row);
});
