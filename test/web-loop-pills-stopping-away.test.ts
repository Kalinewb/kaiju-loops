// A loop that is stopping on a computer that is away says so in the top bar, the bar notices a computer that goes away or
// comes back, and the sentence under the loop names no button, so it is true on Loops and on the project's page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryRouter } from 'react-router-dom';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { createElement, eventSources, find, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { button, loop as projectPage } from './helpers/web-loop.ts';
import { words } from '../shared/words.ts';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { ErrorBoundary } = await import('../web/src/app/error-screen.tsx');
const { markStale } = await import('../web/src/lib/resource.ts');
const { openStream } = await import('../web/src/lib/stream.ts');

const away = words('loop_stopping_away', { machineName: 'Laptop', since: '14:00' });
const loop = (project_id: string, name: string, state: string, code: string, plain = 'x') => ({ project_id, name, stage: 'development', setup_state: 'ready', state, engineers_max: 1, machine: 'Laptop', reason: { code, tech: 'x', plain } });

async function app(t: TestContext, path: string, answer: () => object) {
  const m = await mount(t, () => createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: [path] }), children: createElement(ErrorBoundary, { children: createElement(App) }) }));
  m.net.on('GET /api/loops', answer);
  await act(async () => markStale());
  await m.settle();
  return m;
}
const pills = (box: Node_) => (find(box, (n) => n.nodeName === 'HEADER')!.all() as Node_[]).filter((n) => n.nodeName === 'A' && (n.attributes.href ?? '').startsWith('/loop/'));
const shown = (box: Node_) => pills(box).map((n) => n.textContent.trim());
const classes = (pill: Node_) => {
  const dot = find(pill, (n) => n.attributes['aria-hidden'] === 'true')!;
  return (dot.attributes.class ?? dot.attributes.className ?? '').split(' ');
};
const isFilled = (pill: Node_) => classes(pill).includes('bg-ok');
const isHollow = (pill: Node_) => classes(pill).includes('bg-transparent') && !isFilled(pill);

test('a stopping loop whose computer is away says so, with a hollow dot', async (t) => {
  const m = await app(t, '/now', () => ({ loops: [
    loop('a', 'Notch', 'stopping', 'loop_stopping_away'),
    loop('b', 'Kaiju Planner', 'stopping', 'loop_stopping'),
  ] }));
  assert.deepEqual(shown(m.box), ['Notch · stopping, computer away', 'Kaiju Planner · stopping']);
  assert.ok(pills(m.box).every(isHollow), 'all hollow');
});

test('a computer that goes away or comes back changes the pill on a machines message alone', async (t) => {
  let code = 'loop_running';
  const m = await app(t, '/now', () => ({ loops: [loop('p1', 'Notch', 'running', code)] }));
  assert.deepEqual(shown(m.box), ['Notch · running']);
  openStream();
  const machines = async () => {
    await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic: 'machines' }) }); });
    await m.settle();
  };
  code = 'loop_machine_away';
  await machines();
  assert.deepEqual(shown(m.box), ['Notch · computer away']);
  assert.ok(isHollow(pills(m.box)[0]), 'hollow while away');
  code = 'loop_running';
  await machines();
  assert.deepEqual(shown(m.box), ['Notch · running']);
  assert.ok(isFilled(pills(m.box)[0]), 'filled again');
});

test('the sentence names no button', () => {
  assert.ok(!away.plain.includes('Press'), away.plain);
});

test('on Loops the sentence stands with a button that reads Stop now', async (t) => {
  const m = await app(t, '/loops', () => ({ loops: [loop('p1', 'Notch', 'stopping', 'loop_stopping_away', away.plain)] }));
  assert.ok(m.view().includes(away.plain), m.view());
  assert.ok(button(m, 'Stop now'), 'Stop now');
});

test('on the project\'s page the same sentence stands with a button that reads Stop now', async (t) => {
  const m = await projectPage(t);
  m.net.on('GET /api/projects/p1/loops', () => ({ loops: [{
    id: 'p1', project_id: 'p1', name: 'Build', job: 'build', wakes: 'always', wakes_arg: null, state: 'stopping',
    limits: { goal: 'steady', week_share: 50, engineers_max: 2, reserve_pct: 20 }, people: [], reason: away,
  }] }));
  await act(async () => markStale());
  await m.settle();
  assert.ok(m.view().includes(away.plain), m.view());
  assert.equal(button(m, 'Stop now: Build').textContent.trim(), 'Stop now');
});
