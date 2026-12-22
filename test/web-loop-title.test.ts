// The Loop page is titled with the project's name, never its id; "Loop" while the name is not known.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, eventSources, find, json, mount } from './helpers/web-harness.ts';

const { LoopScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { openStream } = await import('../web/src/lib/stream.ts');

const ID = 'b7e6c1d2-0000-4000-8000-000000000001';
const entry = (name: string) => ({ project_id: ID, name });

async function loop(t: TestContext, answer: () => Response | object | Promise<Response | object>) {
  const router = createMemoryRouter([{ path: '/loop/:project', element: createElement(LoopScreen) }], { initialEntries: [`/loop/${ID}`] });
  const m = await mount(t, () => createElement(RouterProvider, { router }));
  m.net.on('GET /api/loops', answer);
  m.net.on(`GET /api/projects/${ID}/rules`, () => ({ rules: [] }));
  m.net.on(`GET /api/projects/${ID}/people`, () => ({ people: [], choices: { providers: [] } }));
  m.net.on(`GET /api/projects/${ID}/areas`, () => ({ areas: [] }));
  return m;
}
const h1 = (m: Awaited<ReturnType<typeof loop>>) => find(m.box, (n) => n.nodeName === 'H1')?.textContent;
const start = (m: Awaited<ReturnType<typeof loop>>) => act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }); openStream(); eventSources[0].onopen!({}); });

test('the heading is the project name, not its id', async (t) => {
  const m = await loop(t, () => ({ loops: [entry('Kaiju Planner')] }));
  await start(m);
  await m.settle();
  assert.equal(h1(m), 'Kaiju Planner · loop');
  assert.equal(h1(m)!.includes(ID), false);
});

test('before the answer arrives the heading is just Loop', async (t) => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  const m = await loop(t, async () => { await gate; return { loops: [entry('Kaiju Planner')] }; });
  await start(m);
  assert.equal(h1(m), 'Loop');
  release();
  await m.settle();
  assert.equal(h1(m), 'Kaiju Planner · loop');
});

test('a failed read, or a project not in the list, leaves the heading Loop with no error drawn', async (t) => {
  const failed = await loop(t, () => json(404, { error: 'The loops are gone.' }));
  await start(failed);
  await failed.settle();
  assert.equal(h1(failed), 'Loop');
  assert.equal(failed.view().includes('The loops are gone.'), false);
});

test('a project that is not in the list is titled Loop', async (t) => {
  const m = await loop(t, () => ({ loops: [{ project_id: 'other', name: 'Other' }] }));
  await start(m);
  await m.settle();
  assert.equal(h1(m), 'Loop');
});

test('a renamed project shows its new name after a loops message', async (t) => {
  let name = 'Kaiju Planner';
  const m = await loop(t, () => ({ loops: [entry(name)] }));
  await start(m);
  await m.settle();
  assert.equal(h1(m), 'Kaiju Planner · loop');
  name = 'Kaiju Board';
  await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic: 'loops' }) }); });
  await m.settle();
  assert.equal(h1(m), 'Kaiju Board · loop');
});
