// "Add a project", Start step: the step takes the keyboard's place, and so does a refusal (also a repeated one).
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { createElement, find, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { StartStep } = await import('../web/src/screens/setup/StartStep.tsx');
const REFUSAL = 'Choose a machine for this project first.';

async function step(t: TestContext) {
  const m = await mount(t, () => createElement(StartStep, { projectId: 'p2', name: 'Thing', onStarted: () => {} }));
  m.net.on('POST /api/loops/p2/start', () => json(400, { error: REFUSAL }));
  await m.settle();
  return m;
}
const active = () => (globalThis as any).document.activeElement;
const all = (m: Awaited<ReturnType<typeof step>>) => m.box.all() as Node_[];
const heading = (m: Awaited<ReturnType<typeof step>>) => find(m.box, (n) => n.nodeName === 'H2' && n.textContent === 'Start')!;
const button = (m: Awaited<ReturnType<typeof step>>) => all(m).find((n) => n.nodeName === 'BUTTON' && n.textContent === 'Start the loop')!;
const alertLine = (m: Awaited<ReturnType<typeof step>>) => all(m).find((n) => n.attributes.role === 'alert')!;

test('the Start heading has the keyboard as soon as the step appears', async (t) => {
  const m = await step(t);
  assert.ok(heading(m));
  assert.equal(heading(m).attributes.tabindex, '-1');
  assert.ok(active() === heading(m));
});

test('a refused start puts the keyboard on the refusal line, again on a second refusal', async (t) => {
  const m = await step(t);
  await act(async () => { await press(button(m)); });
  await m.settle();
  assert.ok(alertLine(m));
  assert.equal(alertLine(m).textContent, REFUSAL);
  assert.equal(alertLine(m).attributes.tabindex, '-1');
  assert.ok(active() === alertLine(m));
  (button(m) as any).focus();
  assert.ok(active() === button(m));
  await act(async () => { await press(button(m)); });
  await m.settle();
  assert.equal(alertLine(m).textContent, REFUSAL);
  assert.ok(active() === alertLine(m), 'the same words take the keyboard again');
});
