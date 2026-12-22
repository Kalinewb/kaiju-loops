// The line under an idea says why nobody shapes it, so an open Plan reads again when a loop starts or stops and when a
// computer goes away or comes back, and shows the new line.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { createElement, eventSources, mount } from './helpers/web-harness.ts';
import type { Plan } from '../shared/plan.ts';

const { PlanScreen } = await import('../web/src/screens/plan/PlanScreen.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');

for (const topic of ['loops', 'machines']) {
  test(`a ${topic} message makes Plan read again, and the new line shows under the idea`, async (t) => {
    let line = 'Waiting for the product manager to shape it.';
    const answer = (): Plan => ({
      goals: [], projects: [{ id: 'p1', name: 'Notch' }],
      ideas: [{ id: 'i1', text: 'Team presets', project: 'Notch', projectId: 'p1', state: 'shaping', status: { tech: 'shaping', plain: line } }],
    });
    const router = createMemoryRouter([{ path: '*', element: createElement(PlanScreen) }], { initialEntries: ['/plan'] });
    const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router })));
    m.net.on('GET /api/plan', answer);
    m.net.on('GET /api/queue', () => ({ tasks: [] }));
    openStream();
    const send = async (name: string) => {
      await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic: name }) }); });
      await m.settle();
    };
    await send('plan');
    assert.match(m.view(), /Waiting for the product manager to shape it\./);
    const reads = () => m.net.sent.filter((s) => s.method === 'GET' && s.path === '/api/plan').length;
    const before = reads();
    line = 'The computer "Laptop" has not answered.';
    await send(topic);
    assert.equal(reads(), before + 1);
    assert.match(m.view(), /The computer "Laptop" has not answered\./);
  });
}
