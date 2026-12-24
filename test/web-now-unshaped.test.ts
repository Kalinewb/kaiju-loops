// The "could not be shaped" section on Now: each such task with one Open that shows its detail and changes nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, Fragment } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { assertBefore } from './helpers/text-order.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import type { Mode } from '../shared/api.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const HEADING = 'Waiting for you: could not be shaped';
const PLAIN = 'The answer could not be used, so it has stopped asking.';
const TECH = 'triage stopped after 3 refused answers';
const midnight = () => new Date().setHours(0, 0, 0, 0);
const w = (tech: string, plain: string) => ({ tech, plain });
const none = w('none', 'None.');
const answer = (more: Partial<NowAnswer> = {}): NowAnswer => ({
  projects: 1, since: midnight(), cards: [], red: [], moves: [],
  figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 },
  ...more,
});
const task = { id: 'N-2', title: 'Show the battery', projectName: 'Notch', status: w(TECH, PLAIN) };
const both = answer({ unshaped: [task], stopped: [{ id: 'N-1', title: 'Now playing', projectName: 'Notch', status: w('held', 'You stopped it.') }] });
const detail: TaskDetail = {
  id: 'N-2', stage: 'triage', priority: 'medium', title: 'Show the battery', projectName: 'Notch', status: w(TECH, PLAIN),
  attempts: [], assignees: [{ value: 'auto', label: w('Automatic', 'Automatic (the lead decides)') }], assigned: 'auto', reason: w('not assigned yet', 'Nobody has this task yet.'),
};

async function open(t: TestContext, o: { mode?: Mode; now?: NowAnswer; width?: number } = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router })), { width: o.width });
  m.net.on(`GET /api/now?since=${midnight()}`, () => o.now ?? both);
  m.net.on('GET /api/tasks/N-2', () => detail);
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'guided' }));
  await m.settle();
  await act(async () => { const { refreshAll } = await import('../web/src/lib/resource.ts'); refreshAll(); });
  await m.settle();
  return m;
}
const openButton = (m: { box: Node_ }) => byText(m.box, 'button', 'Open');

test('the heading, the title and the plain status show in Simple, the technical one in Advanced', async (t) => {
  const simple = (await open(t)).view();
  assert.ok(simple.includes(HEADING) && simple.includes('Show the battery'));
  assert.ok(simple.includes(`Notch · ${PLAIN}`));
  assert.ok(!simple.includes(TECH));
  const advanced = (await open(t, { mode: 'advanced' })).view();
  assert.ok(advanced.includes(`Notch · ${TECH}`));
});

test('Open shows the task\'s detail, sends no change, and closing gives the keyboard back to the button', async (t) => {
  const m = await open(t);
  const button = openButton(m)!;
  assert.equal(button.attributes['aria-label'], 'Open: Show the battery');
  await press(button); await m.settle();
  assert.equal(dialogs(m.box).length, 1);
  assert.ok(m.net.sent.some((s) => s.method === 'GET' && s.path === '/api/tasks/N-2'));
  assert.deepEqual(m.net.sent.filter((s) => s.method !== 'GET'), []);
  const panel = dialogs(m.box)[0]!;
  await press((panel.all() as Node_[]).find((n) => n.nodeName === 'BUTTON' && (n.textContent.trim() === 'Close' || n.attributes['aria-label'] === 'Close'))); await m.settle();
  assert.equal(dialogs(m.box).length, 0);
  assert.equal((button.ownerDocument as any).activeElement, button);
});

test('with no list, or an empty one, there is no heading and no Open button', async (t) => {
  for (const now of [answer(), answer({ unshaped: [] })]) {
    const m = await open(t, { now });
    assert.ok(!m.view().includes(HEADING));
    assert.equal(openButton(m), undefined);
  }
});

test('on a phone and on a wide screen it stands before "Stopped by you"', async (t) => {
  for (const width of [390, 1200]) assertBefore((await open(t, { width })).view(), HEADING, 'Stopped by you');
});
