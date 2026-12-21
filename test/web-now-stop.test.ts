// The card detail's Stop: a task that waits its turn or is being worked on shows it, pressing it posts once to the stop
// route and shows the server's note with Undo, a refusal shows the server's plain reason and no Undo, and a held, shaping,
// merged or dropped task shows no Stop at all. No dialog asks first: the change is made and Undo is offered.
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
import { STOPPABLE } from '../shared/flow.ts';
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
const STOPPED = 'You stopped this task. Nothing starts it again until you say so.';

/** Now with one card, its detail open. `stop` is the stop route's answer; the task is held once the route accepted. */
async function open(t: TestContext, o: { mode?: Mode; stage?: Stage; stop?: () => Response } = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  let stage: Stage = o.stage ?? 'ready';
  m.net.on(`GET /api/now?since=${midnight()}`, () => board);
  m.net.on('GET /api/tasks/N-1', () => detail({ stage }));
  m.net.on('POST /api/tasks/N-1/stop', () => {
    if (o.stop) return o.stop();
    stage = 'held';
    return new Response(JSON.stringify({ changeId: 'c1', note: { code: 'held_stopped', ...w('held: stopped by the owner', STOPPED) } }), { status: 200, headers: { 'x-change-id': 'c1' } });
  });
  m.net.on('POST /api/undo/c1', () => { stage = 'ready'; return { ok: true, changeId: 'c2' }; });
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'guided' }));
  await m.settle();
  // The first read ran before the answers above were in place.
  await act(async () => { const { refreshAll } = await import('../web/src/lib/resource.ts'); refreshAll(); });
  await m.settle();
  await press(find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes('Now playing'))!); await m.settle();
  return m;
}
const button = (m: { box: Node_ }, label: string) => byText(m.box, 'button', label);
const panel = (m: { box: Node_ }) => (m.box.all() as Node_[]).find((n) => n.attributes.role === 'dialog')!;
const labels = (m: { box: Node_ }) => (panel(m).all() as Node_[]).filter((n) => n.nodeName === 'BUTTON').map((n) => n.textContent);
const posts = (m: { net: { sent: { method: string; path: string; body: any }[] } }) => m.net.sent.filter((s) => s.method === 'POST');
/** Every accepted change has the screen read again a moment later (lib/api.ts); this waits until that read is drawn. */
const readAgain = async (m: { settle: () => Promise<void> }) => { await act(async () => { await new Promise((r) => setTimeout(r, 100)); }); await m.settle(); };

test('a ready card shows Stop; pressing it posts once to the stop route and shows the note with Undo, with no dialog first', async (t) => {
  const m = await open(t);
  assert.ok(button(m, 'Stop'), 'a ready card shows Stop');
  assert.equal(posts(m).length, 0, 'opening changes nothing');
  await press(button(m, 'Stop')); await m.settle();
  assert.deepEqual(posts(m).map((s) => [s.path, s.body]), [['/api/tasks/N-1/stop', {}]], 'one request, sent at once');
  assert.ok(m.view().includes(STOPPED), 'the Undo line says the note in plain words');
  assert.ok(button(m, 'Undo'), 'Undo is offered');
  await readAgain(m);
  assert.equal(button(m, 'Stop'), undefined, 'the task is on hold now, so there is nothing left to stop');
});

test('Undo after Stop posts the undo of that change, and the card can be stopped again', async (t) => {
  const m = await open(t);
  await press(button(m, 'Stop')); await m.settle();
  await press(button(m, 'Undo')); await m.settle();
  assert.deepEqual(posts(m).map((s) => s.path), ['/api/tasks/N-1/stop', '/api/undo/c1']);
  await readAgain(m);
  assert.ok(button(m, 'Stop'), 'the task waits for its turn again');
});

test('a refused Stop shows the server\'s plain reason as a toast, offers no Undo, and reads the task again', async (t) => {
  const why = 'This task is being added to the project right now, so it cannot be stopped. It will be finished in a moment. Nothing was changed.';
  const m = await open(t, { stage: 'merging', stop: () => json(409, { error: why, code: 'stop_task_merging' }) });
  const reads = () => m.net.sent.filter((s) => s.method === 'GET' && s.path === '/api/tasks/N-1').length;
  const before = reads();
  await press(button(m, 'Stop')); await m.settle();
  assert.deepEqual(posts(m).map((s) => s.path), ['/api/tasks/N-1/stop']);
  assert.ok(m.view().includes(why));
  assert.equal(button(m, 'Undo'), undefined);
  assert.ok(reads() > before, 'the detail is read again: the task may have moved on');
});

const HAS_STOP: Record<Stage, boolean> = { triage: false, ready: true, building: true, tests: true, review: true, merging: true, held: false, merged: false, dropped: false };
test('Stop is drawn for a task that waits its turn or is being worked on, and for no other', async (t) => {
  assert.deepEqual([...STOPPABLE], ['ready', 'building', 'tests', 'review', 'merging']);
  for (const [stage, shown] of Object.entries(HAS_STOP) as [Stage, boolean][]) {
    await t.test(stage, async (t) => {
      const m = await open(t, { stage });
      assert.equal(button(m, 'Stop') !== undefined, shown);
    });
  }
});

test('the technical appearance has the same Stop button and the same buttons around it', async (t) => {
  const simple = await open(t);
  const tech = await open(t, { mode: 'advanced' });
  assert.ok(button(tech, 'Stop'));
  assert.deepEqual(labels(tech), labels(simple), 'the same buttons in the same order');
  await press(button(tech, 'Stop')); await tech.settle();
  assert.deepEqual(posts(tech).map((s) => s.path), ['/api/tasks/N-1/stop']);
  assert.ok(button(tech, 'Undo'));
});
