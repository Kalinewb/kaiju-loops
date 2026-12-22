// Now follows the project chosen in the top bar: no choice (or 'all') reads /api/now with `since` only, a chosen
// project is added to the read, and choosing 'all' again reads it without a project.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { createElement, json, mount } from './helpers/web-harness.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { SCOPE_KEY, setScope } = await import('../web/src/lib/scope.ts');

const PROJECT = 'p-chosen';

async function now(t: import('node:test').TestContext, saved: Record<string, string>) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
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
  const reads = (from = 0) => m.net.sent.slice(from).filter((s) => s.method === 'GET' && s.path.startsWith('/api/now')).map((s) => s.path);
  return { ...m, reads };
}

test('with nothing stored no read of /api/now has a project', async (t) => {
  const m = await now(t, {});
  const r = m.reads();
  assert.ok(r.length > 0);
  assert.ok(r.every((p) => /^\/api\/now\?since=\d+$/.test(p)), r.join());
});

test('with a project stored the read carries it and still carries since', async (t) => {
  const m = await now(t, { [SCOPE_KEY]: PROJECT });
  const r = m.reads();
  assert.ok(r.some((p) => p.includes(`project=${PROJECT}`) && p.includes('since=')), r.join());
});

test("choosing 'all' afterwards reads without a project", async (t) => {
  const m = await now(t, { [SCOPE_KEY]: PROJECT });
  const before = m.net.sent.length;
  await act(async () => setScope('all'));
  await m.settle();
  const r = m.reads(before);
  assert.ok(r.length > 0);
  assert.equal(r.some((p) => p.includes('project=')), false);
});
