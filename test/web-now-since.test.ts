// Now and Ask count "today" from this device's midnight. The page's fake server answers any day, so this checks the day sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, mount, press } from './helpers/web-harness.ts';
import type { NowAnswer } from '../shared/now.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');

const none = { tech: 'none', plain: 'None.' };
const board: NowAnswer = { projects: 1, since: 0, cards: [], red: [], moves: [], figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 } };

test("Now and Ask send today's local midnight as `since`", async (t) => {
  // A clock held just before midnight, so the day cannot change under the test.
  const Real = Date;
  const clock = new Real(2026, 0, 15, 23, 59, 59, 999).getTime();
  class Held extends Real {
    constructor(...a: unknown[]) { super(...((a.length ? a : [clock]) as [number])); }
    setHours(h: number, m = 0, s = 0, ms = 0) { return this.setTime(new Real(this.getFullYear(), this.getMonth(), this.getDate(), h, m, s, ms).getTime()); }
  }
  globalThis.Date = Held as DateConstructor;
  t.after(() => { globalThis.Date = Real; });
  const midnight = new Real(2026, 0, 15).getTime();

  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(NowScreen) : null; }
  const router = createMemoryRouter([{ path: '*', element: createElement(Later) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(RouterProvider, { router }));
  m.net.on(`GET /api/now?since=${midnight}`, () => board);
  m.net.on(`GET /api/ask?q=waiting&since=${midnight}`, () => ({ q: 'waiting', lead: none, groups: [] }));
  await act(async () => show(true));
  await m.settle();
  await press(byText(m.box, 'button', 'Why is it waiting?'));
  await m.settle();

  const sent = (start: string) => [...new Set(m.net.sent.filter((s) => s.path.startsWith(start)).map((s) => s.path))];
  assert.deepEqual(sent('/api/now?'), [`/api/now?since=${midnight}`]);
  assert.deepEqual(sent('/api/ask?'), [`/api/ask?q=waiting&since=${midnight}`]);
});
