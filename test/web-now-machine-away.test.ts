// A computer that goes away without a job publishes only the topic 'machines', so an open detail and an open Ask answer
// listen to it and are read again.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { byText, createElement, eventSources, mount, press } from './helpers/web-harness.ts';
import type { Mounted } from './helpers/web-harness.ts';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { Ask } = await import('../web/src/screens/now/Ask.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');
const { ASK_BUTTONS } = await import('../shared/ask.ts');

const w = (tech: string, plain: string) => ({ tech, plain });
const none = w('none', 'None.');
const midnight = new Date().setHours(0, 0, 0, 0);
const away = 'Waits for the computer "Laptop".';

const send = async (m: Mounted, topic: string) => {
  await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic }) }); });
  await m.settle();
};

/** Serves `path` with a status that changes, then checks that only a 'machines' or other listened-to message reads it again. */
async function readsAgain(m: Mounted, path: string, change: () => void) {
  const reads = () => m.net.sent.filter((s) => s.method === 'GET' && s.path === path).length;
  openStream();
  const first = reads();
  await send(m, 'prefs');
  assert.equal(reads(), first);
  change();
  await send(m, 'machines');
  assert.equal(reads(), first + 1);
  assert.ok(m.view().includes(away), m.view());
}

async function reload(m: Mounted) {
  const { refreshAll } = await import('../web/src/lib/resource.ts');
  await act(async () => { refreshAll(); });
  await m.settle();
}

test("a 'machines' message makes an open detail be read again", async (t: TestContext) => {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(RouterProvider, { router }));
  let status = w('waiting to start', 'Waiting for its turn.');
  m.net.on(`GET /api/now?since=${midnight}`, () => ({
    projects: 1, since: midnight, red: [], moves: [],
    cards: [{ id: 'N-1', stage: 'ready', priority: 'high', title: 'Now playing', projectName: 'Notch', status: w('card', 'On the board.') }],
    figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 },
  }));
  m.net.on('GET /api/tasks/N-1', () => ({ id: 'N-1', stage: 'ready', priority: 'high', title: 'Now playing', projectName: 'Notch', status, attempts: [], assignees: [], assigned: 'auto', reason: none }));
  await reload(m);
  await press((m.box.all() as any[]).find((n) => n.nodeName === 'BUTTON' && n.textContent.includes('Now playing')));
  await m.settle();
  await readsAgain(m, '/api/tasks/N-1', () => { status = w('machine asleep', away); });
});

test("a 'machines' message makes an open Ask answer be read again", async (t: TestContext) => {
  const m = await mount(t, () => createElement(Ask, { since: midnight }));
  const path = `/api/ask?q=waiting&since=${midnight}`;
  let text = w('waiting to start', 'Waiting for its turn.');
  m.net.on(`GET ${path}`, () => ({ q: 'waiting', lead: w('1 waiting', '1 task is waiting.'), groups: [{ text, projectName: 'Notch', count: 1, taskCount: 1, tasks: [{ id: 'N-1', title: 'Now playing', projectName: 'Notch', at: midnight }] }] }));
  await press(byText(m.box, 'button', ASK_BUTTONS.waiting));
  await m.settle();
  await readsAgain(m, path, () => { text = w('machine asleep', away); });
});
