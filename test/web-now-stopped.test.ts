// The "Stopped by you" section on Now: each stopped task with one Start, no dialog, Undo after, a refusal says why.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, Fragment } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { Mode } from '../shared/api.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const midnight = () => new Date().setHours(0, 0, 0, 0);
const w = (tech: string, plain: string) => ({ tech, plain });
const none = w('none', 'None.');
const answer = (more: Partial<NowAnswer> = {}): NowAnswer => ({
  projects: 1, since: midnight(), cards: [], red: [], moves: [],
  figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 },
  ...more,
});
const stopped = { stopped: [{ id: 'N-1', title: 'Now playing', projectName: 'Notch', status: w('held: stopped by the owner', 'You stopped this task. Nothing starts it again until you say so.') }] };

async function open(t: TestContext, o: { mode?: Mode; now?: NowAnswer; start?: () => Response } = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  m.net.on(`GET /api/now?since=${midnight()}`, () => o.now ?? answer(stopped));
  m.net.on('POST /api/tasks/N-1/start', () => o.start ? o.start() : new Response(JSON.stringify({ changeId: 'c1', note: { code: 'task_started', ...w('started', 'You started this task again. It is waiting for its turn.') } }), { status: 200, headers: { 'x-change-id': 'c1' } }));
  m.net.on('POST /api/undo/c1', () => ({ ok: true, changeId: 'c2' }));
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'guided' }));
  await m.settle();
  await act(async () => { const { refreshAll } = await import('../web/src/lib/resource.ts'); refreshAll(); });
  await m.settle();
  return m;
}
const button = (m: { box: Node_ }, label: string) => byText(m.box, 'button', label);
const posts = (m: { net: { sent: { method: string; path: string }[] } }) => m.net.sent.filter((s) => s.method === 'POST').map((s) => s.path);
const nowReads = (m: { net: { sent: { method: string; path: string }[] } }) => m.net.sent.filter((s) => s.method === 'GET' && s.path.startsWith('/api/now')).length;

test('the heading, the title and the plain status show in Simple, the technical one in Advanced', async (t) => {
  const simple = (await open(t)).view();
  assert.ok(simple.includes('Stopped by you') && simple.includes('Now playing'));
  assert.ok(simple.includes('Notch · You stopped this task. Nothing starts it again until you say so.'));
  const adv = (await open(t, { mode: 'advanced' })).view();
  assert.ok(adv.includes('Notch · held: stopped by the owner'));
});

test('Start posts once, shows the note with Undo, and Undo posts the undo of that change', async (t) => {
  const m = await open(t);
  await press(button(m, 'Start')!); await m.settle();
  assert.deepEqual(posts(m), ['/api/tasks/N-1/start']);
  assert.ok(m.view().includes('You started this task again. It is waiting for its turn.'));
  await press(button(m, 'Undo')!); await m.settle();
  assert.deepEqual(posts(m), ['/api/tasks/N-1/start', '/api/undo/c1']);
});

test('a refusal shows the server\'s sentence, offers no Undo, and reads Now again', async (t) => {
  const why = 'This task is not stopped any more. Nothing was changed.';
  const m = await open(t, { start: () => json(409, { error: why, code: 'start_task_not_stopped' }) });
  const before = nowReads(m);
  await press(button(m, 'Start')!); await m.settle();
  assert.deepEqual(posts(m), ['/api/tasks/N-1/start']);
  assert.ok(m.view().includes(why));
  assert.equal(button(m, 'Undo'), undefined);
  assert.ok(nowReads(m) > before);
});

test('with no stopped key, or an empty list, there is no heading and no Start button', async (t) => {
  for (const now of [answer(), answer({ stopped: [] })]) {
    const m = await open(t, { now });
    assert.ok(!m.view().includes('Stopped by you'));
    assert.equal(button(m, 'Start'), undefined);
  }
});

test('the Start button names the task in its aria-label', async (t) => {
  const m = await open(t);
  const b = find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent === 'Start')!;
  assert.equal(b.attributes['aria-label'], 'Start: Now playing');
});
