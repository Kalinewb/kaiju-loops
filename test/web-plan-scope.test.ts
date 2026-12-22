// Plan follows the project chosen in the top bar: no choice (or 'all') reads /api/plan and /api/queue as they are, a
// chosen project is added to both reads, and choosing 'all' again reads both without it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { createElement, json, mount } from './helpers/web-harness.ts';

const { PlanScreen } = await import('../web/src/screens/plan/PlanScreen.tsx');
const { SCOPE_KEY, setScope } = await import('../web/src/lib/scope.ts');

const PROJECT = 'p-chosen';

async function plan(t: import('node:test').TestContext, saved: Record<string, string>) {
  const router = createMemoryRouter([{ path: '*', element: createElement(PlanScreen) }], { initialEntries: ['/plan'] });
  let wrapped = false;
  const m = await mount(t, () => {
    // The project list must be served from the very first read, or the choice falls back to 'all' while it is unknown.
    if (!wrapped) {
      wrapped = true;
      const inner = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => (url === '/api/projects'
        ? json(200, { projects: [{ id: PROJECT, values: { name: 'Chosen' } }] })
        : inner(url as never, init))) as typeof fetch;
    }
    return createElement(RouterProvider, { router });
  }, { saved });
  const paths = () => [...new Set(m.net.sent.filter((s) => s.method === 'GET' && /^\/api\/(plan|queue)/.test(s.path)).map((s) => s.path))].sort();
  return { ...m, paths };
}

test('with nothing stored both reads have no query', async (t) => {
  const m = await plan(t, {});
  assert.deepEqual(m.paths(), ['/api/plan', '/api/queue']);
});

test('with a project stored both reads carry it', async (t) => {
  const m = await plan(t, { [SCOPE_KEY]: PROJECT });
  assert.deepEqual(m.paths(), [`/api/plan?project=${PROJECT}`, `/api/queue?project=${PROJECT}`]);
});

test("choosing 'all' afterwards reads both without a project", async (t) => {
  const m = await plan(t, { [SCOPE_KEY]: PROJECT });
  const before = m.net.sent.length;
  await act(async () => setScope('all'));
  await m.settle();
  const after = m.net.sent.slice(before).filter((s) => s.method === 'GET').map((s) => s.path);
  assert.ok(after.includes('/api/plan'));
  assert.ok(after.includes('/api/queue'));
  assert.equal(after.some((p) => p.includes('project=')), false);
});
