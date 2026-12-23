// An empty log says why: nothing yet while the attempt runs, and no log to show once it is over.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { byText, createElement, mount, press } from './helpers/web-harness.ts';
import type { Mode } from '../shared/api.ts';

const { JobLogView } = await import('../web/src/screens/now/JobLogView.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const YET = 'Nothing has been sent from the machine yet.';
const GONE = 'There is no log to show. Logs are removed 30 days after the work is finished, and some attempts never send one.';

async function shown(t: TestContext, mode: Mode, done: boolean): Promise<string> {
  const m = await mount(t, () => createElement(JobLogView, { jobId: 'j1', onClose: () => {} }));
  m.net.on('GET /api/jobs/j1/log', () => ({ text: '', from: 0, size: 0, done }));
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }));
  await m.settle();
  // The view reads as soon as it appears, before the answer above was in place: read once more.
  await press(byText(m.box, 'button', 'Try again'));
  await m.settle();
  return m.box.textContent;
}

for (const [mode, name] of [['simple', 'Simple'], ['advanced', 'Advanced']] as const) {
  test(`${name}: an empty log of finished work says there is no log to show`, async (t) => {
    const text = await shown(t, mode, true);
    assert.ok(text.includes(GONE), text);
    assert.ok(!text.includes(YET));
    assert.ok(!text.includes('still running'));
  });
  test(`${name}: an empty log of a running attempt says nothing has been sent yet`, async (t) => {
    const text = await shown(t, mode, false);
    assert.ok(text.includes(YET), text);
    assert.ok(!text.includes(GONE));
  });
}
