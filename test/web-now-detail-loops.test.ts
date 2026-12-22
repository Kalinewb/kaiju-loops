// A loop that starts or stops publishes 'loops', so an open task detail listens to it and is read again.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { createElement, eventSources, mount, press } from './helpers/web-harness.ts';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');

const w = (tech: string, plain: string) => ({ tech, plain });
const none = w('none', 'None.');
const midnight = new Date().setHours(0, 0, 0, 0);
const stopped = 'Stopped by you.';

test("a 'loops' message makes an open detail be read again", async (t: TestContext) => {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(RouterProvider, { router }));
  let status = w('waiting to start', 'Waiting for its turn.');
  m.net.on(`GET /api/now?since=${midnight}`, () => ({
    projects: 1, since: midnight, red: [], moves: [],
    cards: [{ id: 'N-1', stage: 'ready', priority: 'high', title: 'Now playing', projectName: 'Notch', status: w('card', 'On the board.') }],
    figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 },
  }));
  m.net.on('GET /api/tasks/N-1', () => ({ id: 'N-1', stage: 'ready', priority: 'high', title: 'Now playing', projectName: 'Notch', status, attempts: [], assignees: [], assigned: 'auto', reason: none }));
  const { refreshAll } = await import('../web/src/lib/resource.ts');
  await act(async () => { refreshAll(); });
  await m.settle();
  await press((m.box.all() as any[]).find((n) => n.nodeName === 'BUTTON' && n.textContent.includes('Now playing')));
  await m.settle();
  const reads = () => m.net.sent.filter((s) => s.method === 'GET' && s.path === '/api/tasks/N-1').length;
  openStream();
  const first = reads();
  status = w('stopped by the owner', stopped);
  await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic: 'loops' }) }); });
  await m.settle();
  assert.equal(reads(), first + 1);
  assert.ok(m.view().includes(stopped), m.view());
});
