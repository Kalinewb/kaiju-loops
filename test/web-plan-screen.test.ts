// The Plan screen: seeded data is drawn, each button sends the right request and offers Undo, a refusal is shown in the
// server's words, and both lists are read again on a message. No project is named, as there is no project chooser yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, dialogs, eventSources, find, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { Plan, QueueTask } from '../shared/plan.ts';

const { PlanScreen } = await import('../web/src/screens/plan/PlanScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');

const goal = (id: string, title: string) => ({ id, title, project: 'Notch', progress: { tech: '1/4 tasks merged', plain: '1 of 4 tasks merged' }, merged: 1, total: 4 });
const task = (id: string, title: string): QueueTask => ({ id, title, project: 'Notch', priority: 'medium', why: null });
const idea = (id: string, text: string, more = {}) => ({ id, text, project: 'Notch', projectId: 'p1', state: 'new' as const, status: null, ...more });
const PLAN: Plan = {
  goals: [goal('g1', 'Live board'), goal('g2', 'Run records')],
  ideas: [idea('i1', 'Team presets')],
  projects: [{ id: 'p1', name: 'Notch' }],
};
const QUEUE = { tasks: [task('N-1', 'Now playing'), task('N-2', 'Sync notes')] };
const done = (changeId: string | null, plain: string) => ({ changeId, note: { code: 'x', tech: `tech: ${plain}`, plain } });

async function plan(t: TestContext, answers: { plan?: () => Response | object; queue?: () => Response | object } = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(PlanScreen) }], { initialEntries: ['/plan'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  m.net.on('GET /api/plan', answers.plan ?? (() => PLAN));
  m.net.on('GET /api/queue', answers.queue ?? (() => QUEUE));
  openStream();
  const send = async (topic: string) => {
    await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic }) }); });
    await m.settle();
  };
  // The first read happened before the answers above were in place.
  await send('plan');
  const posts = () => m.net.sent.filter((s) => s.method === 'POST').map((s) => [s.path, s.body]);
  const reads = (path: string) => m.net.sent.filter((s) => s.method === 'GET' && s.path === path).length;
  return { ...m, send, posts, reads };
}
/** After a change the app reads its lists again a moment later (lib/api.ts). */
async function changed(m: { settle: () => Promise<void> }) {
  await act(() => new Promise<void>((done) => setTimeout(done, 100)));
  await m.settle();
}
const named = (m: { box: Node_ }, label: string) => (m.box.all() as Node_[]).find((n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label);
const button = (m: { box: Node_ }, label: string) => byText(m.box, 'button', label);

test('the goals, the queue and the ideas are drawn, read without a project', async (t) => {
  const m = await plan(t);
  const view = m.view();
  for (const shown of ['Goals, in order', 'Live board', '1 of 4 tasks merged', 'Run records', 'Queue', 'Now playing', 'Sync notes', 'Ideas', 'Team presets']) assert.ok(view.includes(shown), shown);
  assert.equal(view.includes('Nothing to plan yet.'), false);
  const reads = m.net.sent.filter((s) => s.method === 'GET' && (s.path.startsWith('/api/plan') || s.path.startsWith('/api/queue'))).map((s) => s.path);
  assert.deepEqual([...new Set(reads)].sort(), ['/api/plan', '/api/queue']);
  assert.equal(dialogs(m.box).length, 0);
});

test('with no goals, no queued tasks and no ideas the empty state keeps its words', async (t) => {
  const m = await plan(t, { plan: () => ({ goals: [], ideas: [], projects: [] }), queue: () => ({ tasks: [] }) });
  assert.match(m.view(), /Nothing to plan yet\./);
  assert.match(m.view(), /Your goals in order, the queue of next tasks and the ideas you typed will appear here\./);
  assert.equal(m.view().includes('Goals, in order'), false);
});

test('one queued task alone is enough to show the lists', async (t) => {
  const m = await plan(t, { plan: () => ({ goals: [], ideas: [], projects: [] }), queue: () => ({ tasks: [task('N-1', 'Now playing')] }) });
  assert.match(m.view(), /Now playing/);
  assert.equal(m.view().includes('Nothing to plan yet.'), false);
});

test('Move down sends the move, offers Undo, and Undo goes through /api/undo', async (t) => {
  const m = await plan(t);
  m.net.on('POST /api/goals/g1/move', () => done('c1', 'Goal moved down.'));
  m.net.on('POST /api/undo/c1', () => ({ ok: true, changeId: 'c2' }));
  await press(named(m, 'Move down: Live board')); await changed(m);
  assert.deepEqual(m.posts(), [['/api/goals/g1/move', { dir: 'down' }]]);
  assert.match(m.view(), /Goal moved down\./);
  assert.equal(dialogs(m.box).length, 0);
  await press(button(m, 'Undo')); await changed(m);
  assert.deepEqual(m.posts()[1], ['/api/undo/c1', {}]);
  assert.match(m.view(), /Undone\./);
});

test('Top sends the task to the top of the queue and offers Undo', async (t) => {
  const m = await plan(t);
  m.net.on('POST /api/tasks/N-2/top', () => done('c3', 'It is now first in the queue.'));
  await press(named(m, 'Top: Sync notes')); await m.settle();
  assert.deepEqual(m.posts(), [['/api/tasks/N-2/top', {}]]);
  assert.match(m.view(), /It is now first in the queue\./);
  assert.ok(button(m, 'Undo'), 'Undo is offered');
});

test('Shape it and Drop send their requests and offer Undo', async (t) => {
  const m = await plan(t);
  m.net.on('POST /api/ideas/i1/shape', () => done('c4', 'The product manager is shaping it.'));
  m.net.on('POST /api/ideas/i1/drop', () => done('c5', 'Idea dropped.'));
  await press(button(m, 'Shape it')); await m.settle();
  assert.deepEqual(m.posts(), [['/api/ideas/i1/shape', {}]]);
  assert.match(m.view(), /The product manager is shaping it\./);
  assert.ok(button(m, 'Undo'), 'Undo is offered');
  await press(button(m, 'Drop')); await m.settle();
  assert.deepEqual(m.posts()[1], ['/api/ideas/i1/drop', {}]);
  assert.match(m.view(), /Idea dropped\./);
});

test('an idea for no project, with several projects, is shaped for the project shown in the chooser', async (t) => {
  const m = await plan(t, { plan: () => ({ ...PLAN, ideas: [idea('i2', 'Loose idea', { project: null, projectId: null })], projects: [{ id: 'p1', name: 'Notch' }, { id: 'p2', name: 'Kaiju' }] }) });
  m.net.on('POST /api/ideas/i2/shape', () => done('c6', 'Shaping.'));
  await press(button(m, 'Shape it')); await m.settle();
  assert.deepEqual(m.posts(), [['/api/ideas/i2/shape', { project: 'p1' }]]);
});

test('a refusal is shown in the server\'s words, with no Undo', async (t) => {
  const m = await plan(t);
  m.net.on('POST /api/ideas/i1/drop', () => json(409, { error: 'This idea was already shaped or dropped, so nothing was changed.' }));
  await press(button(m, 'Drop')); await m.settle();
  assert.match(m.view(), /This idea was already shaped or dropped, so nothing was changed\./);
  assert.equal(button(m, 'Undo'), undefined);
});

test('both lists are read again on a tasks message and on a plan message', async (t) => {
  let ready = [task('N-1', 'Now playing')];
  const m = await plan(t, { queue: () => ({ tasks: ready }) });
  const [plans, queues] = [m.reads('/api/plan'), m.reads('/api/queue')];
  ready = [task('N-1', 'Now playing'), task('N-3', 'Fresh task')];
  await m.send('tasks');
  assert.equal(m.reads('/api/plan'), plans + 1);
  assert.equal(m.reads('/api/queue'), queues + 1);
  assert.match(m.view(), /Fresh task/);
  await m.send('plan');
  assert.equal(m.reads('/api/plan'), plans + 2);
  assert.equal(m.reads('/api/queue'), queues + 2);
});

test('a list that could not be read says why, and "Try again" reads it again', async (t) => {
  let ok = false;
  const m = await plan(t, { queue: () => (ok ? QUEUE : json(500, { error: 'The queue could not be read.' })) });
  assert.match(m.view(), /The queue could not be read\./);
  // What was read before stays on screen under the reason.
  assert.match(m.view(), /Live board/);
  ok = true;
  await press(button(m, 'Try again')); await m.settle();
  assert.match(m.view(), /Sync notes/);
  assert.equal(m.view().includes('The queue could not be read.'), false);
});
