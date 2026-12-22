// A card the stuck detector flagged shows why, in the mode's wording; one that is moving says nothing about it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, mount } from './helpers/web-harness.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { Mode } from '../shared/api.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const midnight = () => new Date().setHours(0, 0, 0, 0);
const w = (tech: string, plain: string) => ({ tech, plain });
const STUCK = w('stuck: 5 h in building', 'Stuck: it has been in building for 5 hours.');

const answer = (stuck: boolean): NowAnswer => ({
  projects: 1, since: midnight(),
  cards: [{ id: 'N-2', stage: 'building', priority: 'high', title: 'Slow one', projectName: 'Notch', status: w('building', 'Being built.'), ...(stuck && { stuck: STUCK }) }],
  red: [],
  figures: { atWork: 1, engineers: 4, idle: w('busy', 'Busy.'), tests: { count: 0, cause: w('-', '-') }, slot: { count: 0, cause: w('-', '-') }, mergedToday: 0 },
  moves: [],
});

async function now(t: TestContext, a: NowAnswer, mode: Mode) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(NowScreen) : null; }
  const router = createMemoryRouter([{ path: '*', element: createElement(Later) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(RouterProvider, { router }));
  m.net.on(`GET /api/now?since=${midnight()}`, () => a);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }); show(true); });
  await m.settle();
  return m.view();
}

test('Simple shows the plain stuck text, Advanced the technical one', async (t) => {
  const simple = await now(t, answer(true), 'simple');
  assert.match(simple, /Stuck: it has been in building for 5 hours\./);
  assert.equal(simple.includes('stuck: 5 h in building'), false);
  const adv = await now(t, answer(true), 'advanced');
  assert.match(adv, /stuck: 5 h in building/);
  assert.equal(adv.includes('Stuck: it has been'), false);
});

test('a card without stuck shows no text starting with Stuck', async (t) => {
  const v = await now(t, answer(false), 'simple');
  assert.match(v, /Slow one/);
  assert.equal(/Stuck/i.test(v), false);
});
