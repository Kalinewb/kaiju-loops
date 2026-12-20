// The Now screen on a seeded answer: red line, board, figures and moves in both modes, the empty state, and reading again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, eventSources, find, json, mount, press } from './helpers/web-harness.ts';
import { assertBefore } from './helpers/text-order.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { Mode } from '../shared/api.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');
const { refreshAll } = await import('../web/src/lib/resource.ts');
const { setMe } = await import('../web/src/lib/me.ts');

const midnight = () => new Date().setHours(0, 0, 0, 0);
const w = (tech: string, plain: string) => ({ tech, plain });

const seeded = (more: Partial<NowAnswer> = {}): NowAnswer => ({
  projects: 1, since: midnight(),
  cards: [
    { id: 'N-1', stage: 'ready', priority: 'high', title: 'Now playing', projectName: 'Notch', status: w('waiting to start', 'Waiting for its turn.') },
    { id: 'N-2', stage: 'tests', priority: 'critical', title: 'Stand-in bar', projectName: 'Notch', status: w('waiting for the tests · 3 ahead', 'Waiting for the tests to start.'), problem: w('./dev/hosting.sh (exit 1)', 'The tests did not pass.') },
    { id: 'N-3', stage: 'merged', priority: 'low', title: 'Keyboard cursor', projectName: 'Notch', status: w('merged 0123', 'Now part of the project.'), mergedAt: midnight() },
  ],
  red: [{ projectName: 'Notch', status: w('main line red', 'Notch: the tests fail on its main line.'), why: w('repair N-9', 'A repair is on its way.') }],
  figures: { atWork: 0, engineers: 4, idle: w('no ready task', 'No task is ready to be built.'), tests: { count: 1, cause: w('1 slot', 'Only one test run at a time.') }, slot: { count: 0, cause: w('-', '-') }, mergedToday: 1 },
  moves: [{ at: midnight(), text: w('N-3: merged 0123', 'Keyboard cursor: passed its tests.') }],
  ...more,
});

/** Draws the screen once the fake server knows its answer. */
async function now(t: TestContext, answer: () => Response | object, o: { mode?: Mode; saved?: Record<string, string> } = {}) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(NowScreen) : null; }
  const router = createMemoryRouter([{ path: '*', element: createElement(Later) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(RouterProvider, { router }), { saved: o.saved });
  m.net.on(`GET /api/now?since=${midnight()}`, answer);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'guided' }); show(true); });
  await m.settle();
  return m;
}
const reads = (m: { net: { sent: { path: string }[] } }) => m.net.sent.filter((s) => s.path.startsWith('/api/now')).length;

test('Simple: the red line, the board, the figures and the moves, in that order and in plain words', async (t) => {
  const v = (await now(t, () => seeded())).view();
  assertBefore(v, 'Notch: the tests fail on its main line.', 'Ready 1');
  assertBefore(v, 'Ready 1', 'Engineers at work 0 of 4');
  assertBefore(v, 'Engineers at work 0 of 4', "Team's moves");
  assert.match(v, /Now playingNotch · Waiting for its turn\./);
  assert.match(v, /Problem: The tests did not pass\./);
  assert.match(v, /Now part of the project\. · 00:00/);
  assert.match(v, /No task is ready to be built\./);
  assert.match(v, /00:00 · Keyboard cursor: passed its tests\./);
  for (const hidden of ['N-1', 'hosting.sh', 'main line red', 'No project yet', 'Loading', 'Updated']) assert.equal(v.includes(hidden), false, hidden);
});

test('Advanced: the same screen in the technical wording, with ids', async (t) => {
  const v = (await now(t, () => seeded(), { mode: 'advanced' })).view();
  for (const shown of ['Notch: main line red', 'N-2', 'waiting for the tests · 3 ahead', 'Problem: ./dev/hosting.sh (exit 1)', 'no ready task', 'N-3: merged 0123']) assert.ok(v.includes(shown), shown);
  assert.equal(v.includes('Waiting for its turn.'), false);
});

test('no project: the empty state with its one next step, and no board', async (t) => {
  const m = await now(t, () => seeded({ projects: 0, cards: [], red: [], moves: [] }));
  assert.match(m.view(), /No project yet\./);
  assert.equal(byText(m.box, 'a', 'Add a project')!.attributes.href, '/setup');
  assert.equal(m.view().includes('Engineers at work'), false);
});

test('a message about tasks reads Now again and draws what is new; a topic it does not show is ignored', async (t) => {
  let title = 'Before';
  const m = await now(t, () => seeded({ cards: [{ ...seeded().cards[0], title }] }));
  assert.match(m.view(), /Before/);
  openStream();
  const send = async (topic: string) => {
    await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic }) }); });
    await m.settle();
  };
  const first = reads(m);
  await send('prefs');
  assert.equal(reads(m), first);
  title = 'After';
  await send('tasks');
  assert.equal(reads(m), first + 1);
  assert.match(m.view(), /After/);
  for (const topic of ['events', 'loops', 'machines', 'questions']) await send(topic);
  assert.equal(reads(m), first + 5);
});

test('a failed read says why, "Try again" reads it again, and a later failure keeps the board', async (t) => {
  let ok = false;
  const m = await now(t, () => (ok ? seeded() : json(500, { error: 'The board could not be read.' })));
  assert.match(m.view(), /The board could not be read\./);
  assert.equal(m.view().includes('No project yet'), false);
  ok = true;
  await press(byText(m.box, 'button', 'Try again')); await m.settle();
  assert.match(m.view(), /Now playing/);
  assert.equal(m.view().includes('could not be read'), false);
  ok = false;
  await act(async () => refreshAll()); await m.settle();
  assertBefore(m.view(), 'The board could not be read.', 'Now playing');
});

test('E-ink: the "Updated" line stays above the board, and a card press changes nothing', async (t) => {
  const m = await now(t, () => seeded(), { saved: { 'vibmngr-appearance': 'eink' } });
  assertBefore(m.view(), 'Update now', 'Ready 1');
  const before = m.view();
  await press(find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes('Now playing')));
  assert.equal(m.view(), before);
});
