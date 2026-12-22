// The card detail's Start: a held card shows Start (and no Stop); pressing it posts once to the start route and shows the
// server's note with Undo; a refusal shows the server's reason and reads the task again; no other stage shows Start.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { Fragment } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import type { Mode } from '../shared/api.ts';
import type { Stage } from '../shared/flow.ts';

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
const STARTED = 'The task is back in the queue and waits for its turn.';

/** Now with one card, its detail open. `start` is the start route's answer; the task is ready again once the route accepted. */
async function open(t: TestContext, o: { mode?: Mode; stage?: Stage; start?: () => Response } = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  let stage: Stage = o.stage ?? 'held';
  m.net.on(`GET /api/now?since=${midnight()}`, () => board);
  m.net.on('GET /api/tasks/N-1', () => detail({ stage, ...(stage === 'held' ? { canStart: true } : {}) }));
  m.net.on('POST /api/tasks/N-1/start', () => {
    if (o.start) return o.start();
    stage = 'ready';
    return new Response(JSON.stringify({ changeId: 'c1', note: { code: 'queued_again', ...w('queued again', STARTED) } }), { status: 200, headers: { 'x-change-id': 'c1' } });
  });
  m.net.on('POST /api/undo/c1', () => { stage = 'held'; return { ok: true, changeId: 'c2' }; });
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'guided' }));
  await m.settle();
  // The first read ran before the answers above were in place.
  await act(async () => { const { refreshAll } = await import('../web/src/lib/resource.ts'); refreshAll(); });
  await m.settle();
  await press(find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes('Now playing'))!); await m.settle();
  return m;
}
const panel = (m: { box: Node_ }) => (m.box.all() as Node_[]).find((n) => n.attributes.role === 'dialog')!;
const labels = (m: { box: Node_ }) => (panel(m).all() as Node_[]).filter((n) => n.nodeName === 'BUTTON').map((n) => n.textContent);
const button = (m: { box: Node_ }, label: string) => (panel(m).all() as Node_[]).find((n) => n.nodeName === 'BUTTON' && n.textContent === label);
const posts = (m: { net: { sent: { method: string; path: string; body: any }[] } }) => m.net.sent.filter((s) => s.method === 'POST');
/** Every accepted change has the screen read again a moment later (lib/api.ts); this waits until that read is drawn. */
const readAgain = async (m: { settle: () => Promise<void> }) => { await act(async () => { await new Promise((r) => setTimeout(r, 100)); }); await m.settle(); };


test('a held card shows Start and no Stop; pressing it posts once and shows the note with Undo, with no dialog first', async (t) => {
  const m = await open(t);
  assert.ok(button(m, 'Start'));
  assert.equal(button(m, 'Stop'), undefined);
  assert.equal(posts(m).length, 0, 'opening changes nothing');
  await press(button(m, 'Start')); await m.settle();
  assert.deepEqual(posts(m).map((s) => [s.path, s.body]), [['/api/tasks/N-1/start', {}]]);
  assert.ok(m.view().includes(STARTED));
  assert.ok(byText(m.box, 'button', 'Undo'), 'Undo is offered');
  assert.equal((m.box.all() as Node_[]).filter((n) => n.attributes.role === 'dialog').length, 1, 'only the card panel, no dialog asks first');
  await readAgain(m);
  assert.equal(button(m, 'Start'), undefined, 'the task is queued now');
  assert.ok(button(m, 'Stop'));
});

test('Undo after Start posts the undo of that change', async (t) => {
  const m = await open(t);
  await press(button(m, 'Start')); await m.settle();
  await press(byText(m.box, 'button', 'Undo')!); await m.settle();
  assert.deepEqual(posts(m).map((s) => s.path), ['/api/tasks/N-1/start', '/api/undo/c1']);
  await readAgain(m);
  assert.ok(button(m, 'Start'), 'the task is held again');
});

test('a refused Start shows the server\'s reason as a toast, offers no Undo, and reads the task again', async (t) => {
  const why = 'This task is no longer stopped. Nothing was changed.';
  const m = await open(t, { start: () => json(409, { error: why, code: 'start_task_not_held' }) });
  const reads = () => m.net.sent.filter((s) => s.method === 'GET' && s.path === '/api/tasks/N-1').length;
  const before = reads();
  await press(button(m, 'Start')); await m.settle();
  assert.deepEqual(posts(m).map((s) => s.path), ['/api/tasks/N-1/start']);
  assert.ok(m.view().includes(why));
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
  assert.ok(reads() > before);
});

const STAGES: Stage[] = ['triage', 'ready', 'building', 'tests', 'review', 'merging', 'held', 'merged', 'dropped'];
test('Start is drawn for a held task and for no other stage', async (t) => {
  for (const stage of STAGES) {
    await t.test(stage, async (t) => {
      const m = await open(t, { stage });
      assert.equal(button(m, 'Start') !== undefined, stage === 'held');
    });
  }
});

test('a task held for its OK shows no Start', async (t) => {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  m.net.on(`GET /api/now?since=${midnight()}`, () => board);
  m.net.on('GET /api/tasks/N-1', () => detail({ stage: 'held', status: w('held for the owner\'s OK', 'Waiting for your OK.') }));
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }));
  await m.settle();
  await act(async () => { const { refreshAll } = await import('../web/src/lib/resource.ts'); refreshAll(); });
  await m.settle();
  await press(find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes('Now playing'))!); await m.settle();
  assert.equal(button(m, 'Start'), undefined);
  assert.equal(posts(m).length, 0);
});
