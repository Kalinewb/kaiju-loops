// Insights: the finding names the test-run time, and "Try two test runs at once" gives the project's machine two test
// slots through PATCH /api/machines/:id, offering Undo; it shows only when the machine has exactly one slot.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { InsightsAnswer, InsightsData, TestRun } from '../shared/insights.ts';
import { byText, createElement, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { InsightsScreen } = await import('../web/src/screens/insights/InsightsScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { useToasts } = await import('../web/src/lib/toast.ts');

const EMPTY = { projects: [] } as never;
const time = {
  includesAsleep: false,
  projects: [{
    projectId: 'p1', name: 'Notch', note: null, totalMs: 100, phases: [],
    groups: [{ group: 'tests', ms: 90, share: 0.9 }, { group: 'building', ms: 10, share: 0.1 }],
  }],
} as never;
const data = { merged: EMPTY, share: EMPTY, cost: EMPTY, unmerged: EMPTY, time, perDay: EMPTY, failures: EMPTY, spend: EMPTY } as unknown as InsightsData;
const SENTENCE = 'One test run takes about 43 minutes and only one runs at a time.';
const run = (o: Partial<TestRun> = {}): TestRun => ({ projectId: 'p1', minutes: 43, samples: 5, machineId: 'm1', machineName: 'Studio', testSlots: 1, ...o });

function Toasts() {
  return createElement('ul', null, useToasts().map((x) => createElement('li', { key: x.id, 'data-tone': x.tone }, x.text, x.action ? createElement('button', { onClick: () => void x.action!.run() }, x.action.label) : null)));
}
const Both = () => createElement('div', null, createElement(InsightsScreen), createElement(Toasts));

async function mounted(t: TestContext, testRuns: TestRun[], patch?: (b: any) => Response | object) {
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  let reads = 0;
  let wrapped = false;
  const answer = (): InsightsAnswer => ({ since: 0, until: Date.now(), asleep: false, data, jobNames: {}, testRuns });
  const m = await mount(t, () => {
    if (!wrapped) {
      wrapped = true;
      const inner = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (String(url).startsWith('/api/insights?')) { reads++; return json(200, answer()); }
        return inner(url as never, init);
      }) as typeof fetch;
    }
    return createElement(Both);
  }, { me });
  m.net.on('PATCH /api/machines/m1', patch ?? (() => new Response('{}', { status: 200, headers: { 'x-change-id': 'c1' } })));
  m.net.on('POST /api/undo/c1', () => ({}));
  await act(async () => setMe(me));
  await m.settle();
  return { m, reads: () => reads };
}
const button = (m: { box: Node_ }) => byText(m.box, 'button', 'Try two test runs at once');
const patches = (m: { net: { sent: { method: string; path: string; body: any }[] } }) => m.net.sent.filter((s) => s.method === 'PATCH');

test('with one test slot the finding names the test-run time and the button shows', async (t) => {
  const { m } = await mounted(t, [run()]);
  assert.ok(m.view().includes(SENTENCE));
  assert.ok(button(m));
  assert.ok(!button(m)!.attributes.disabled);
});

test('pressing it sends one PATCH with two slots, offers Undo that posts the undo, and reads again', async (t) => {
  const { m, reads } = await mounted(t, [run()]);
  await press(button(m));
  await m.settle();
  assert.equal(patches(m).length, 1);
  assert.equal(patches(m)[0]!.path, '/api/machines/m1');
  assert.deepEqual(patches(m)[0]!.body, { test_slots: 2 });
  assert.ok(m.view().includes('Studio now takes two test runs at once.'));
  assert.ok(reads() >= 2);
  await press(byText(m.box, 'button', 'Undo'));
  await m.settle();
  assert.ok(m.net.sent.some((s) => s.method === 'POST' && s.path === '/api/undo/c1'));
});

test('the button is disabled while the change is on its way', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const { m } = await mounted(t, [run()], async () => { await gate; return new Response('{}', { status: 200, headers: { 'x-change-id': 'c1' } }); });
  await act(async () => { props(button(m)).onClick({ button: 0, preventDefault() {}, stopPropagation() {} }); });
  assert.ok(button(m)!.attributes.disabled !== undefined && button(m)!.attributes.disabled !== null);
  await act(async () => { release(); });
  await m.settle();
  assert.equal(patches(m).length, 1);
});

test('with two slots, or no machine, there is no button', async (t) => {
  const two = await mounted(t, [run({ testSlots: 2 })]);
  assert.ok(two.m.view().includes('Tests are the bottleneck in Notch'));
  assert.equal(button(two.m), undefined);
  const none = await mounted(t, [run({ machineId: null, machineName: null, testSlots: null })]);
  assert.equal(button(none.m), undefined);
});

test('a refusal shows the server\'s words', async (t) => {
  const { m } = await mounted(t, [run()], () => json(409, { error: 'This machine cannot take more test runs.' }));
  await press(button(m));
  await m.settle();
  assert.ok(m.view().includes('This machine cannot take more test runs.'));
  assert.ok((m.box.all() as Node_[]).some((n) => n.attributes['data-tone'] === 'bad'));
  assert.equal(m.view().includes('now takes two'), false);
});

test('an answer without a change id says nothing was changed, offers no Undo, and reads again', async (t) => {
  const { m, reads } = await mounted(t, [run()], () => new Response('{}', { status: 200 }));
  assert.equal(reads(), 1);
  await press(button(m));
  await m.settle();
  assert.equal(patches(m).length, 1);
  assert.ok(m.view().includes('Nothing was changed.'));
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
  assert.equal(m.view().includes('now takes two'), false);
  for (let i = 0; i < 50 && reads() < 2; i++) await m.settle();
  assert.ok(reads() >= 2);
});
