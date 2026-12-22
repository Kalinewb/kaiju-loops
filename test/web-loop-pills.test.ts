// The loop pills in the top bar: one link per project with its loop's word, nothing when unread or empty, a new word after the stream.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryRouter } from 'react-router-dom';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { createElement, eventSources, find, json, mount } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { ErrorBoundary } = await import('../web/src/app/error-screen.tsx');
const { markStale } = await import('../web/src/lib/resource.ts');
const { openStream } = await import('../web/src/lib/stream.ts');

type Answer = () => Response | object;
const loop = (project_id: string, name: string, state: string) => ({ project_id, name, stage: 'development', setup_state: 'ready', state, engineers_max: 1, machine: null, reason: { code: 'x', tech: 'x', plain: 'x' } });

async function bar(t: TestContext, answer: Answer) {
  const m = await mount(t, () => createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: ['/now'] }), children: createElement(ErrorBoundary, { children: createElement(App) }) }));
  m.net.on('GET /api/loops', answer);
  await act(async () => markStale());
  await m.settle();
  return m;
}
const header = (m: Mounted) => find(m.box, (n) => n.nodeName === 'HEADER')!;
const pills = (m: Mounted) => (header(m).all() as Node_[]).filter((n) => n.nodeName === 'A' && (n.attributes.href ?? '').startsWith('/loop/'));

test('two loops give two links with their words and addresses', async (t) => {
  const m = await bar(t, () => ({ loops: [loop('p1', 'Notch', 'running'), loop('p2', 'Kaiju Planner', 'stopped')] }));
  const p = pills(m);
  assert.deepEqual(p.map((n) => n.textContent.trim()), ['Notch · running', 'Kaiju Planner · stopped']);
  assert.deepEqual(p.map((n) => n.attributes.href), ['/loop/p1', '/loop/p2']);
  assert.ok(p.every((n) => /min-h-target/.test(n.attributes.class ?? n.attributes.className ?? '')));
});

test('each state shows its word', async (t) => {
  const m = await bar(t, () => ({ loops: [loop('a', 'A', 'running'), loop('b', 'B', 'stopping'), loop('c', 'C', 'stopped'), loop('d', 'D', 'setting_up')] }));
  assert.deepEqual(pills(m).map((n) => n.textContent.trim()), ['A · running', 'B · stopping', 'C · stopped', 'D · setting up']);
});

test('a 404 or an empty list draws no pill and no error text', async (t) => {
  for (const answer of [() => json(404, {}), () => ({ loops: [] })] as Answer[]) {
    const m = await bar(t, answer);
    assert.equal(pills(m).length, 0);
    assert.equal(/error|wrong|could not/i.test(header(m).textContent), false);
  }
});

test('after a loops message the pill shows the new word', async (t) => {
  let state = 'running';
  const m = await bar(t, () => ({ loops: [loop('p1', 'Notch', state)] }));
  assert.equal(pills(m)[0].textContent.trim(), 'Notch · running');
  state = 'stopped';
  openStream();
  await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic: 'loops' }) }); });
  await m.settle();
  assert.equal(pills(m)[0].textContent.trim(), 'Notch · stopped');
});
