// The top line of Now, mounted as the Now screen is: merged counts per project and the open questions from /api/questions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, mount } from './helpers/web-harness.ts';
import type { NowAnswer } from '../shared/now.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const midnight = () => new Date().setHours(0, 0, 0, 0);
const w = (s: string) => ({ tech: s, plain: s });
const merged = (id: string, projectName: string) => ({ id, stage: 'merged' as const, priority: 'low' as const, title: id, projectName, status: w('merged'), mergedAt: midnight() });

const answer = (): NowAnswer => ({
  projects: 2, since: midnight(),
  cards: [merged('a', 'Notch'), merged('b', 'Kaiju Planner'), merged('c', 'Kaiju Planner')],
  red: [],
  figures: { atWork: 0, engineers: 1, idle: w('-'), tests: { count: 0, cause: w('-') }, slot: { count: 0, cause: w('-') }, mergedToday: 3 },
  moves: [],
});

async function now(t: TestContext, questions: () => Response | object) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(NowScreen) : null; }
  const router = createMemoryRouter([{ path: '*', element: createElement(Later) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(RouterProvider, { router }));
  m.net.on(`GET /api/now?since=${midnight()}`, answer);
  m.net.on('GET /api/questions', questions);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }); show(true); });
  await m.settle();
  return m;
}

test('the top line shows the merged counts and the one open question', async (t) => {
  const q = { id: 'q1', kind: 'ask', project: 'Notch', taskId: null, taskTitle: null, blocks: null, body: w('Which way?'), choices: [], canDismiss: true };
  const v = (await now(t, () => ({ questions: [q] }))).view();
  assert.ok(v.includes('Today: 3 merged (Kaiju Planner 2, Notch 1) · 1 thing waits for you'), v);
});

test('when the questions cannot be read, only the merged part shows', async (t) => {
  const v = (await now(t, () => new Response('no', { status: 500 }))).view();
  assert.ok(v.includes('Today: 3 merged (Kaiju Planner 2, Notch 1)'), v);
  assert.equal(v.includes('waits for you'), false);
  assert.equal(v.includes('nothing waits'), false);
});
