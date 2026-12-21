// The card detail's 'Assigned to' choice: one option per assignee the server sent, a change posts to the assign route and offers
// Undo, a refusal says why and the choice goes back to what the server holds, and an ended task shows the assignee as text.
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
import type { Stage } from '../shared/flow.ts';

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

async function open(t: TestContext, o: { mode?: Mode; task?: Partial<TaskDetail>; assign?: (hold: (value: string) => void) => Response } = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  let held = 'auto';
  m.net.on(`GET /api/now?since=${midnight()}`, () => board);
  m.net.on('GET /api/tasks/N-1', () => detail({ assigned: held, ...o.task }));
  m.net.on('GET /api/tasks/N-3', () => detail({ id: 'N-3', stage: 'merged', title: 'Keyboard cursor', assigned: 'person:ana', attempts: [] }));
  m.net.on('POST /api/tasks/N-1/assign', (b) => {
    if (o.assign) return o.assign((value) => { held = value; });
    held = b.to;
    return new Response(JSON.stringify({ changeId: 'c1', note: w('assigned', 'Ana has this task now.') }), { status: 200, headers: { 'x-change-id': 'c1' } });
  });
  m.net.on('POST /api/undo/c1', () => { held = 'auto'; return { ok: true, changeId: 'c2' }; });
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'guided' }));
  await m.settle();
  await act(async () => { const { refreshAll } = await import('../web/src/lib/resource.ts'); refreshAll(); });
  await m.settle();
  return m;
}
const card = (m: { box: Node_ }, title: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes(title))!;
const button = (m: { box: Node_ }, label: string) => byText(m.box, 'button', label);
const panel = (m: { box: Node_ }) => (m.box.all() as Node_[]).find((n) => n.attributes.role === 'dialog')!;
const select = (m: { box: Node_ }) => (panel(m).all() as Node_[]).find((n) => n.nodeName === 'SELECT');
const options = (s: Node_) => (s.all() as Node_[]).filter((n) => n.nodeName === 'OPTION').map((n) => [props(n).value, n.textContent]);
const pick = (s: Node_, value: string) => act(async () => { props(s).onChange({ target: { value }, currentTarget: { value } }); });
/** Every accepted change has the screen read again a moment later (lib/api.ts); this waits until that read is drawn. */
const readAgain = async (m: { settle: () => Promise<void> }) => { await act(async () => { await new Promise((r) => setTimeout(r, 100)); }); await m.settle(); };
const posts = (m: { net: { sent: { method: string; path: string; body: any }[] } }) => m.net.sent.filter((s) => s.method === 'POST');

test('a ready task has an Assigned to select, one option per assignee, in plain words in Simple mode', async (t) => {
  const m = await open(t);
  await press(card(m, 'Now playing')); await m.settle();
  const s = select(m)!;
  assert.ok(s, 'the select is drawn');
  assert.deepEqual(options(s), [['auto', 'Automatic (the lead decides)'], ['person:ana', 'Ana'], ['owner', 'Me: the loop leaves it alone']]);
  assert.match(panel(m).textContent, /Assigned to/);
  assert.match(panel(m).textContent, /Nobody has this task yet\./, 'the reason is the hint');
});

test('Advanced mode shows the technical labels', async (t) => {
  const m = await open(t, { mode: 'advanced' });
  await press(card(m, 'Now playing')); await m.settle();
  assert.deepEqual(options(select(m)!), [['auto', 'Automatic'], ['person:ana', 'Ana · engineer'], ['owner', 'Me: the loop leaves it alone']]);
});

test('choosing a person posts exactly { to } to that task, shows the note with Undo, and Undo posts the undo', async (t) => {
  const m = await open(t);
  await press(card(m, 'Now playing')); await m.settle();
  await pick(select(m)!, 'person:ana'); await m.settle();
  assert.deepEqual(posts(m).map((s) => [s.path, s.body]), [['/api/tasks/N-1/assign', { to: 'person:ana' }]]);
  assert.match(m.view(), /Ana has this task now\./);
  await readAgain(m);
  assert.equal(props(select(m)!).value, 'person:ana', 'the choice shows what the server now holds');
  await press(button(m, 'Undo')); await m.settle();
  assert.deepEqual(posts(m).map((s) => s.path), ['/api/tasks/N-1/assign', '/api/undo/c1']);
  await readAgain(m);
  assert.equal(props(select(m)!).value, 'auto', 'Undo puts the choice back');
});

test('when nothing was changed the note is shown without Undo', async (t) => {
  const m = await open(t, { assign: () => json(200, { changeId: null, note: w('unchanged', 'Ana already has this task.') }) });
  await press(card(m, 'Now playing')); await m.settle();
  await pick(select(m)!, 'person:ana'); await m.settle();
  assert.match(m.view(), /Ana already has this task\./);
  assert.equal(button(m, 'Undo'), undefined);
});

test('a refused change says why, offers no Undo, and the select shows what the server holds after reading again', async (t) => {
  // Someone else kept the task meanwhile, so only a new read can show the right choice.
  const m = await open(t, { assign: (hold) => { hold('owner'); return json(409, { error: 'That person does not work on this project.' }); } });
  await press(card(m, 'Now playing')); await m.settle();
  assert.equal(props(select(m)!).value, 'auto');
  await pick(select(m)!, 'person:ana'); await m.settle();
  assert.match(m.view(), /That person does not work on this project\./);
  assert.equal(button(m, 'Undo'), undefined);
  assert.equal(props(select(m)!).value, 'owner');
});

test('a merged task has no select and shows its assignee as text', async (t) => {
  const m = await open(t);
  await press(card(m, 'Keyboard cursor')); await m.settle();
  assert.equal(select(m), undefined);
  assert.match(panel(m).textContent, /Assigned toAna/);
});

const CAN_CHANGE: Record<Stage, boolean> = { triage: true, ready: true, building: true, tests: true, review: true, merging: true, held: true, merged: false, dropped: false };
test('every stage but merged and dropped has the select, even with one choice', async (t) => {
  for (const [stage, canChange] of Object.entries(CAN_CHANGE) as [Stage, boolean][]) {
    await t.test(stage, async (t) => {
      const m = await open(t, { task: { stage, assignees: detail().assignees.slice(0, 1) } });
      await press(card(m, 'Now playing')); await m.settle();
      assert.equal(select(m) !== undefined, canChange);
      assert.match(panel(m).textContent, /Assigned toAutomatic \(the lead decides\)/);
    });
  }
});
