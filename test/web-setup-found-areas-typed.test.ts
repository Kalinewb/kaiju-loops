// "In use" under the files that need extra care counts a folder the owner typed by hand (ReadProject.tsx).
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { byText, createElement, mount } from './helpers/web-harness.ts';

const { ReadProject } = await import('../web/src/screens/setup/ReadProject.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const PATHS = ['server/db/schema.ts', 'deploy/keys/**'];

async function page(t: TestContext, globs: string[]) {
  const found = { tools: 'TypeScript.', how_to_test: 'A script.', release: 'By hand.', activity: 'Daily.', checks: [], stage: 'development', sensitive_areas: PATHS };
  let show: () => void = () => {};
  const { useState } = await import('react');
  function Later() {
    const [on, set] = useState(false); show = () => set(true);
    return on ? createElement(ReadProject, { draftId: 'p2', stage: 'development', onChange: async () => true }) : null;
  }
  const m = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects/p2/read', () => ({ state: 'done', found, failure: null, cost_usd: 0 }));
  m.net.on('GET /api/projects/p2/checks', () => ({ static: [], full: [], timeout_s: 600 }));
  m.net.on('GET /api/projects/p2/areas', () => ({ areas: [{ globs }] }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(); });
  await m.settle();
  return m;
}

test('a found file inside a folder typed by hand says In use', async (t) => {
  const m = await page(t, ['server/db', './deploy/']);
  assert.ok(!byText(m.box, 'button', 'Use these areas'));
  assert.ok(byText(m.box, 'span', 'In use'));
});

test('a typed folder that holds only one of two found paths leaves the button', async (t) => {
  const m = await page(t, ['server/db']);
  assert.ok(byText(m.box, 'button', 'Use these areas'));
});
