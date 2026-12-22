// The Ask box asks about the project chosen in the top bar: no choice (or 'all') reads /api/ask without a project, a
// chosen project is added to each of the three questions, and choosing 'all' again leaves it off.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { byText, createElement, json, mount, press } from './helpers/web-harness.ts';

const { Ask } = await import('../web/src/screens/now/Ask.tsx');
const { SCOPE_KEY, setScope } = await import('../web/src/lib/scope.ts');
const { ASK_BUTTONS, ASK_QUESTIONS } = await import('../shared/ask.ts');

const PROJECT = 'p-chosen';
const SINCE = 1000;

async function box(t: TestContext, saved: Record<string, string>) {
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
    return createElement(Ask, { since: SINCE });
  }, { saved });
  /** Opens each of the three questions and gives the paths sent to /api/ask by doing so. */
  const openEach = async () => {
    const before = m.net.sent.length;
    for (const q of ASK_QUESTIONS) {
      await press(byText(m.box, 'button', ASK_BUTTONS[q]));
      await m.settle();
    }
    return m.net.sent.slice(before).filter((s) => s.method === 'GET' && s.path.startsWith('/api/ask')).map((s) => s.path);
  };
  return { ...m, openEach };
}

const plain = ASK_QUESTIONS.map((q) => `/api/ask?q=${q}&since=${SINCE}`);

test('with nothing stored no question carries a project', async (t) => {
  const m = await box(t, {});
  assert.deepEqual(await m.openEach(), plain);
});

test('with a project stored each question carries it, keeping q and since', async (t) => {
  const m = await box(t, { [SCOPE_KEY]: PROJECT });
  assert.deepEqual(await m.openEach(), plain.map((p) => `${p}&project=${PROJECT}`));
});

test("after choosing 'all' a newly opened question carries no project", async (t) => {
  const m = await box(t, { [SCOPE_KEY]: PROJECT });
  await m.openEach();
  await press(byText(m.box, 'button', 'Close'));
  await act(async () => setScope('all'));
  await m.settle();
  assert.deepEqual(await m.openEach(), plain);
});
