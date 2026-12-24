// Now's line about a full test run that cannot be run: after the red line and before "Needs you" on a wide screen, after
// "Needs you" on a phone; a wait, not a failure.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, eventSources, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { assertBefore } from './helpers/text-order.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { Mode } from '../shared/api.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');
const { setMe } = await import('../web/src/lib/me.ts');

const midnight = () => new Date().setHours(0, 0, 0, 0);
const w = (tech: string, plain: string) => ({ tech, plain });
const RED = 'Notch: the tests fail on its main line.';
const PLAIN = 'Dock: the full test run has not worked.';
const TECH = 'main line not tested since 10:00';
const WHY = 'Dock: it could not be run.';

const seeded = (more: Partial<NowAnswer> = {}): NowAnswer => ({
  projects: 2, since: midnight(), cards: [],
  red: [{ projectName: 'Notch', status: w('main line red', RED), why: w('repair N-9', 'A repair is on its way.') }],
  untested: [{ projectName: 'Dock', status: w(TECH, PLAIN), why: w('not run: npm was not found', WHY) }],
  figures: { atWork: 0, engineers: 4, idle: w('no ready task', 'No task is ready to be built.'), tests: { count: 0, cause: w('-', '-') }, slot: { count: 0, cause: w('-', '-') }, mergedToday: 0 },
  moves: [],
  ...more,
});

async function now(t: TestContext, width: number, o: { answer?: NowAnswer; mode?: Mode } = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(RouterProvider, { router }), { width });
  m.net.on(`GET /api/now?since=${midnight()}`, () => o.answer ?? seeded());
  m.net.on('GET /api/questions', () => ({ questions: [] }));
  openStream();
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'guided' }));
  // The first reads happened before the answers above were in place.
  for (const topic of ['tasks', 'questions']) await act(async () => { eventSources[0]!.onmessage!({ data: JSON.stringify({ topic }) }); });
  await m.settle();
  return m;
}
const times = (text: string, part: string) => text.split(part).length - 1;
const inState = (box: Node_, state: string) => (box.all() as Node_[]).filter((n) => n.attributes['data-state'] === state);

test('wide: after the red line and before Needs you, once', async (t) => {
  const m = await now(t, 1200);
  assertBefore(m.view(), RED, PLAIN);
  assertBefore(m.view(), PLAIN, 'Nothing needs you.');
  assert.equal(times(m.view(), PLAIN), 1);
});

test('phone: after Needs you and the red line, once', async (t) => {
  const m = await now(t, 390);
  assertBefore(m.view(), 'Nothing needs you.', RED);
  assertBefore(m.view(), RED, PLAIN);
  assert.equal(times(m.view(), PLAIN), 1);
});

test('it is a wait, not a failure, and "Why?" opens the reason', async (t) => {
  const m = await now(t, 1200, { answer: seeded({ red: [] }) });
  assert.equal(inState(m.box, 'failed').length, 0);
  const [line] = inState(m.box, 'waiting').filter((n) => n.textContent.includes(PLAIN));
  assert.ok(line);
  assert.ok(!m.view().includes(WHY));
  await press(byText(line, 'button', 'Why?'));
  assert.ok(m.view().includes(WHY));
});

test('Simple shows the plain text, Advanced the technical one with the project', async (t) => {
  const simple = await now(t, 1200);
  assert.ok(!simple.view().includes(TECH));
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: 'advanced', setup: 'guided' }));
  await simple.settle();
  assert.ok(simple.view().includes(`Dock: ${TECH}`));
  assert.ok(!simple.view().includes(PLAIN));
});

test('without the field nothing is drawn', async (t) => {
  const { untested: _, ...without } = seeded({ red: [] });
  const m = await now(t, 1200, { answer: without });
  assert.ok(!m.view().includes(PLAIN));
  assert.equal(inState(m.box, 'waiting').filter((n) => byText(n, 'button', 'Why?')).length, 0);
});
