// Now on a phone: "Needs you" comes before the red line (docs/design/screens.md, Phone); on a wide screen the red line is first.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { createElement, eventSources, mount, resize } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { assertBefore } from './helpers/text-order.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { OpenQuestion } from '../shared/questions.ts';
import type { Mode } from '../shared/api.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');
const { setMe } = await import('../web/src/lib/me.ts');

const midnight = () => new Date().setHours(0, 0, 0, 0);
const w = (tech: string, plain: string) => ({ tech, plain });
const PLAIN = 'Notch: the tests fail on its main line.';
const TECH = 'Notch: main line red';

const seeded = (more: Partial<NowAnswer> = {}): NowAnswer => ({
  projects: 1, since: midnight(),
  cards: [{ id: 'N-1', stage: 'ready', priority: 'high', title: 'Now playing', projectName: 'Notch', status: w('waiting to start', 'Waiting for its turn.') }],
  red: [{ projectName: 'Notch', status: w('main line red', PLAIN), why: w('repair N-9', 'A repair is on its way.') }],
  stopped: [{ id: 'N-2', title: 'Stand-in bar', projectName: 'Notch', status: w('held', 'You stopped it.') }],
  figures: { atWork: 0, engineers: 4, idle: w('no ready task', 'No task is ready to be built.'), tests: { count: 0, cause: w('-', '-') }, slot: { count: 0, cause: w('-', '-') }, mergedToday: 0 },
  moves: [],
  ...more,
});

const question: OpenQuestion = {
  id: 'q1', kind: 'question', project: 'Notch', taskId: null, taskTitle: 'Sync', blocks: null,
  body: w('attempt cap reached', 'The engineers did not get it working.'),
  choices: [{ label: 'Try again', action: 'retry', primary: true }], canDismiss: true,
};

async function now(t: TestContext, width: number, o: { answer?: NowAnswer; questions?: OpenQuestion[]; mode?: Mode } = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(RouterProvider, { router }), { width });
  m.net.on(`GET /api/now?since=${midnight()}`, () => o.answer ?? seeded());
  m.net.on('GET /api/questions', () => ({ questions: o.questions ?? [question] }));
  openStream();
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'guided' }));
  // The first reads happened before the answers above were in place.
  for (const topic of ['tasks', 'questions']) await act(async () => { eventSources[0]!.onmessage!({ data: JSON.stringify({ topic }) }); });
  await m.settle();
  const asked = () => m.net.sent.filter((s) => s.method === 'GET' && s.path === '/api/questions').length;
  return { ...m, asked };
}
const times = (text: string, part: string) => text.split(part).length - 1;
const failed = (box: Node_) => (box.all() as Node_[]).filter((n) => n.attributes['data-state'] === 'failed').length;
/** The today line's words, as the board's cards make them. */
const TODAY = 'Today';

function phoneOrder(view: string, red: string) {
  assertBefore(view, TODAY, 'Needs you (1)');
  assertBefore(view, 'Needs you (1)', red);
  assertBefore(view, red, 'Stopped by you');
  assertBefore(view, 'Stopped by you', 'Ready');
}

test('phone: the today line, Needs you, the red line, what you stopped, then the board', async (t) => {
  const m = await now(t, 390);
  phoneOrder(m.view(), PLAIN);
  assert.equal(times(m.view(), PLAIN), 1);
});

test('wide: the red line comes before Needs you, and is there once', async (t) => {
  const m = await now(t, 1200);
  assertBefore(m.view(), TODAY, PLAIN);
  assertBefore(m.view(), PLAIN, 'Needs you (1)');
  assert.equal(times(m.view(), PLAIN), 1);
});

test('turning the phone moves the red line and does not ask for the questions again', async (t) => {
  const m = await now(t, 390);
  const asked = m.asked();
  await resize(1200); await m.settle();
  assertBefore(m.view(), PLAIN, 'Needs you (1)');
  assert.equal(times(m.view(), PLAIN), 1);
  await resize(390); await m.settle();
  phoneOrder(m.view(), PLAIN);
  assert.equal(times(m.view(), PLAIN), 1);
  assert.equal(m.asked(), asked);
});

test('phone with no question: "Nothing needs you." is followed by the red line', async (t) => {
  const m = await now(t, 390, { questions: [] });
  assertBefore(m.view(), 'Nothing needs you.', PLAIN);
  assertBefore(m.view(), PLAIN, 'Stopped by you');
});

test('with no failing main line nothing is drawn in either place', async (t) => {
  const m = await now(t, 390, { answer: seeded({ red: [] }) });
  assert.equal(failed(m.box), 0);
  await resize(1200); await m.settle();
  assert.equal(failed(m.box), 0);
});

test('Advanced: the same order with the technical line', async (t) => {
  const m = await now(t, 390, { mode: 'advanced' });
  phoneOrder(m.view(), TECH);
  assert.equal(times(m.view(), TECH), 1);
  await resize(1200); await m.settle();
  assertBefore(m.view(), TECH, 'Needs you (1)');
});
