// The loop pills and the reason: a running loop that does no work does not say "running" and has a hollow dot.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryRouter } from 'react-router-dom';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { createElement, eventSources, find, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { setup } from './helpers/server.ts';
import { fillSampleData } from '../server/engine/sample.ts';
import type { LoopEntry, LoopsAnswer } from '../shared/loops.ts';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { ErrorBoundary } = await import('../web/src/app/error-screen.tsx');
const { markStale } = await import('../web/src/lib/resource.ts');
const { openStream } = await import('../web/src/lib/stream.ts');

const loop = (project_id: string, name: string, state: string, code = 'x') => ({ project_id, name, stage: 'development', setup_state: 'ready', state, engineers_max: 1, machine: null, reason: { code, tech: 'x', plain: 'x' } });

async function bar(t: TestContext, answer: () => object) {
  const m = await mount(t, () => createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: ['/now'] }), children: createElement(ErrorBoundary, { children: createElement(App) }) }));
  m.net.on('GET /api/loops', answer);
  await act(async () => markStale());
  await m.settle();
  return m;
}
const pills = (box: Node_) => (find(box, (n) => n.nodeName === 'HEADER')!.all() as Node_[]).filter((n) => n.nodeName === 'A' && (n.attributes.href ?? '').startsWith('/loop/'));
const words = (box: Node_) => pills(box).map((n) => n.textContent.trim());
const dot = (pill: Node_) => find(pill, (n) => n.attributes['aria-hidden'] === 'true')!;
const classes = (n: Node_) => (n.attributes.class ?? n.attributes.className ?? '').split(' ');
const isFilled = (pill: Node_) => classes(dot(pill)).includes('bg-ok');
const isHollow = (pill: Node_) => classes(dot(pill)).includes('bg-transparent') && !isFilled(pill);

test('a loop that stands still or has its computer away says so, with a hollow dot', async (t) => {
  const m = await bar(t, () => ({ loops: [
    loop('a', 'Northwind Shop', 'running', 'loop_sample_still'),
    loop('b', 'Notch', 'running', 'loop_machine_away'),
    loop('c', 'Kaiju Planner', 'running', 'loop_running'),
  ] }));
  assert.deepEqual(words(m.box), ['Northwind Shop · sample, standing still', 'Notch · computer away', 'Kaiju Planner · running']);
  const [still, away, running] = pills(m.box);
  assert.ok(isHollow(still), 'standing still is hollow');
  assert.ok(isHollow(away), 'computer away is hollow');
  assert.ok(isFilled(running), 'running is filled');
});

test('a loop that is not running keeps the word of its state, whatever the reason', async (t) => {
  const m = await bar(t, () => ({ loops: [
    loop('a', 'A', 'stopped', 'loop_sample_still'),
    loop('b', 'B', 'stopping', 'loop_machine_away'),
    loop('c', 'C', 'stopped', 'loop_machine_away'),
    loop('d', 'D', 'stopping', 'loop_sample_still'),
  ] }));
  assert.deepEqual(words(m.box), ['A · stopped', 'B · stopping', 'C · stopped', 'D · stopping']);
  assert.ok(pills(m.box).every(isHollow), 'all hollow');
});

test('when the computer is back the pill says running again, with a filled dot', async (t) => {
  let code = 'loop_machine_away';
  const m = await bar(t, () => ({ loops: [loop('p1', 'Notch', 'running', code)] }));
  assert.deepEqual(words(m.box), ['Notch · computer away']);
  code = 'loop_running';
  openStream();
  await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic: 'loops' }) }); });
  await m.settle();
  assert.deepEqual(words(m.box), ['Notch · running']);
  assert.ok(isFilled(pills(m.box)[0]), 'filled again');
});

test('over the sample data no loop that stands still says running', async (t) => {
  const s = setup();
  t.after(s.close);
  await s.login();
  fillSampleData(s.db, Date.now());
  const answer: LoopsAnswer = (await s.call('GET', '/api/loops')).json;
  const still = answer.loops.filter((l: LoopEntry) => l.reason.code === 'loop_sample_still');
  assert.ok(still.length > 0, 'the sample data has a loop that stands still');
  const m = await bar(t, () => answer);
  for (const l of still) {
    const pill = pills(m.box).find((n) => n.attributes.href === `/loop/${l.project_id}`);
    assert.ok(pill, `a pill for ${l.name}`);
    assert.equal(pill!.textContent.trim(), `${l.name} · sample, standing still`);
    assert.ok(isHollow(pill!), 'hollow');
  }
});
