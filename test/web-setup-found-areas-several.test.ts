// "In use" under the files that need extra care (web/src/screens/setup/ReadProject.tsx) when several areas cover them
// together, with stubbed answers: it is said only of areas that were read. No other suggestion on this page is in use,
// so any "In use" is that of the areas.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { byText, createElement, json, mount } from './helpers/web-harness.ts';

const { ReadProject } = await import('../web/src/screens/setup/ReadProject.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const PATHS = ['server/auth.ts', 'deploy/**'];
const found = { tools: 'TypeScript.', how_to_test: 'A script.', release: 'By hand.', activity: 'Daily.', checks: [{ cmd: 'npm test', expect: 'exit0' }], stage: 'development', sensitive_areas: PATHS };

async function page(t: TestContext, areas: () => object | Response) {
  let show: () => void = () => {};
  const { useState } = await import('react');
  function Later() {
    const [on, set] = useState(false); show = () => set(true);
    return on ? createElement(ReadProject, { draftId: 'p2', stage: 'prototype', onChange: async () => true }) : null;
  }
  const m = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects/p2/read', () => ({ state: 'done', found, failure: null, cost_usd: 0 }));
  m.net.on('GET /api/projects/p2/checks', () => ({ static: [], full: [], timeout_s: 600 }));
  m.net.on('GET /api/projects/p2/areas', areas);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(); });
  return m;
}

const inUse = (m: Awaited<ReturnType<typeof page>>) => byText(m.box, 'span', 'In use');
const button = (m: Awaited<ReturnType<typeof page>>) => byText(m.box, 'button', 'Use these areas');

test('two areas that cover the files together say In use, with no button', async (t) => {
  const m = await page(t, () => ({ areas: [{ globs: ['server/auth.ts'] }, { globs: ['deploy/**'] }] }));
  await m.settle();
  assert.ok(inUse(m));
  assert.ok(!button(m));
});

test('with one file no area holds, the button is there', async (t) => {
  const m = await page(t, () => ({ areas: [{ globs: ['server/auth.ts'] }, { globs: ['pay/**'] }] }));
  await m.settle();
  assert.ok(button(m));
  assert.ok(!inUse(m));
});

test('while the areas are being read, In use is not said', async (t) => {
  let answer: (v: object) => void = () => {};
  const m = await page(t, () => new Promise((done) => { answer = done; }));
  for (let i = 0; i < 100 && !button(m); i++) await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
  assert.ok(button(m));
  assert.ok(!inUse(m));
  await act(async () => answer({ areas: [{ globs: PATHS }] }));
  await m.settle();
  assert.ok(inUse(m));
});

test('after a failed read of the areas, In use is not said', async (t) => {
  const m = await page(t, () => json(500, { error: 'It did not work.', tech: 'areas read failed', code: 'server_error' }));
  await m.settle();
  assert.ok(button(m));
  assert.ok(!inUse(m));
});
