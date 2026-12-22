// Needs you on Now: where it sits, what a press sends, Undo, refusals, and reading the list again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, dialogs, eventSources, json, mount, press } from './helpers/web-harness.ts';
import { assertBefore } from './helpers/text-order.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { OpenQuestion } from '../shared/questions.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');

const midnight = () => new Date().setHours(0, 0, 0, 0);
const none = { tech: 'none', plain: 'None.' };
const board = (projects: number): NowAnswer => ({
  projects, since: midnight(), cards: [], red: [], moves: [],
  figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 },
});
const question: OpenQuestion = {
  id: 'q1', kind: 'question', project: 'Notch', taskId: 'N-1', taskTitle: 'Now playing', blocks: 'This task waits for your answer.',
  body: { tech: 'attempt cap reached', plain: 'The engineers did not get it working.' },
  choices: [{ label: 'Try again', action: 'retry', primary: true }, { label: 'Later', action: 'dismiss' }], canDismiss: false,
};
const other: OpenQuestion = { ...question, id: 'q2', taskId: null, taskTitle: 'Sync', choices: [], canDismiss: true };

async function now(t: TestContext, questions: () => Response | object, projects = 1) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  m.net.on(`GET /api/now?since=${midnight()}`, () => board(projects));
  m.net.on('GET /api/questions', questions);
  openStream();
  const send = async (topic: string) => {
    await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic }) }); });
    await m.settle();
  };
  // The first read happened before the answers above were in place.
  await send('questions');
  const posts = () => m.net.sent.filter((s) => s.method === 'POST').map((s) => [s.path, s.body]);
  const reads = () => m.net.sent.filter((s) => s.method === 'GET' && s.path === '/api/questions').length;
  return { ...m, send, posts, reads };
}
/** After a change the app reads its lists again a moment later (lib/api.ts). */
async function changed(m: { settle: () => Promise<void> }) {
  await act(() => new Promise<void>((done) => setTimeout(done, 100)));
  await m.settle();
}
const button = (m: { box: Parameters<typeof byText>[0] }, label: string) => byText(m.box, 'button', label);

test('Needs you comes before the board, in a column beside it on a wide screen', async (t) => {
  const m = await now(t, () => ({ questions: [question] }));
  assertBefore(m.view(), 'Needs you (1)', 'Ready 0');
  assert.match(m.view(), /The engineers did not get it working\./);
  const grid = (m.box.all() as typeof m.box[]).find((n) => n.attributes.class?.includes('wide:grid-cols-[18.75rem_'));
  assert.ok(grid, 'the two columns are one grid that stacks on a narrow screen');
});

test('a press sends the answer, offers Undo and Undo takes it back, with no dialog', async (t) => {
  let open = [question];
  const m = await now(t, () => ({ questions: open }));
  m.net.on('POST /api/questions/q1/answer', () => { open = []; return { ok: true, changeId: 'c1' }; });
  m.net.on('POST /api/undo/c1', () => { open = [question]; return { ok: true, changeId: 'c2' }; });
  await press(button(m, 'Try again')); await changed(m);
  assert.deepEqual(m.posts(), [['/api/questions/q1/answer', { choice: 'Try again' }]]);
  assert.match(m.view(), /Nothing needs you\./);
  assert.match(m.view(), /Answered: Try again\./);
  assert.equal(dialogs(m.box).length, 0);
  await press(button(m, 'Undo')); await changed(m);
  assert.equal(m.posts()[1][0], '/api/undo/c1');
  assert.match(m.view(), /Needs you \(1\)/);
});

test('an answer with no Undo line (changeId null) says it was answered and offers no Undo', async (t) => {
  let open = [question];
  const m = await now(t, () => ({ questions: open }));
  m.net.on('POST /api/questions/q1/answer', () => { open = []; return { ok: true, changeId: null }; });
  await press(button(m, 'Try again')); await changed(m);
  assert.deepEqual(m.posts(), [['/api/questions/q1/answer', { choice: 'Try again' }]]);
  assert.match(m.view(), /Answered: Try again\./);
  assert.match(m.view(), /Nothing needs you\./);
  assert.equal(button(m, 'Undo'), undefined, 'there is nothing to undo');
});

test('Dismiss posts to dismiss and offers Undo', async (t) => {
  const m = await now(t, () => ({ questions: [other] }));
  m.net.on('POST /api/questions/q2/dismiss', () => ({ ok: true, changeId: 'c3' }));
  await press(button(m, 'Dismiss')); await m.settle();
  assert.deepEqual(m.posts(), [['/api/questions/q2/dismiss', {}]]);
  assert.match(m.view(), /Question dismissed\./);
  assert.ok(button(m, 'Undo'), 'Undo is offered');
});

test('a refusal is shown in the server\'s words, without Undo, and the list is read again', async (t) => {
  let open = [question];
  const m = await now(t, () => ({ questions: open }));
  m.net.on('POST /api/questions/q1/answer', () => { open = []; return json(409, { error: 'This question was already answered.' }); });
  await press(button(m, 'Try again')); await m.settle();
  assert.match(m.view(), /This question was already answered\./);
  assert.match(m.view(), /Nothing needs you\./);
  assert.equal(button(m, 'Undo'), undefined);
});

test('the list is read again on a questions message and on a tasks message', async (t) => {
  let open: OpenQuestion[] = [];
  const m = await now(t, () => ({ questions: open }));
  assert.match(m.view(), /Nothing needs you\./);
  open = [question];
  const before = m.reads();
  await m.send('questions');
  assert.equal(m.reads(), before + 1);
  assert.match(m.view(), /Needs you \(1\)/);
  await m.send('tasks');
  assert.equal(m.reads(), before + 2);
});

test('a list that could not be read says why, and "Try again" reads it again', async (t) => {
  let ok = false;
  const m = await now(t, () => (ok ? { questions: [] } : json(500, { error: 'The questions could not be read.' })));
  assert.match(m.view(), /The questions could not be read\./);
  ok = true;
  await press(button(m, 'Try again')); await m.settle();
  assert.match(m.view(), /Nothing needs you\./);
});

test('without a project the empty state stays as it is', async (t) => {
  const m = await now(t, () => ({ questions: [] }), 0);
  assert.match(m.view(), /No project yet\./);
  assert.equal(m.view().includes('Needs you ('), false);
});
