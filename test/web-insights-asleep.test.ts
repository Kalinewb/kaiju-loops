// Insights remembers 'Count the hours a machine slept' on this device (localStorage), like the appearance.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import {
  attemptsMergedShare, costPerMergedTask, failureReasons, mergedPerDay, mergedPerProject, spendByTemplate,
  spendOnUnmergedWork, timeByPhase,
} from '../server/insights.ts';
import type { InsightsAnswer, InsightsData } from '../shared/insights.ts';
import { setup } from './helpers/server.ts';
import { byText, createElement, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { InsightsScreen } = await import('../web/src/screens/insights/InsightsScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { ASLEEP_KEY } = await import('../web/src/lib/insights-asleep.ts');

const SWITCH = 'Count the hours a machine slept';

function figures(t: TestContext): InsightsData {
  const s = setup(); t.after(s.close);
  const r = { since: Date.now() - 7 * 86_400_000, until: Date.now() };
  return {
    merged: mergedPerProject(s.db, r), share: attemptsMergedShare(s.db, r), cost: costPerMergedTask(s.db, r),
    unmerged: spendOnUnmergedWork(s.db, r), time: timeByPhase(s.db, r, { asleep: false }), perDay: mergedPerDay(s.db, r),
    failures: failureReasons(s.db, r), spend: spendByTemplate(s.db, r),
  };
}

async function mounted(t: TestContext, saved?: Record<string, string>) {
  const data = figures(t);
  const asked: URLSearchParams[] = [];
  let wrapped = false;
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  const m = await mount(t, () => {
    if (!wrapped) {
      wrapped = true;
      const inner = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (String(url).startsWith('/api/insights?')) {
          const q = new URLSearchParams(String(url).split('?')[1]);
          asked.push(q);
          const answer = { since: Date.UTC(2026, 11, 15, 12), until: Date.now(), asleep: q.get('asleep') === '1', data, jobNames: {} } as unknown as InsightsAnswer;
          return json(200, answer);
        }
        return inner(url as never, init);
      }) as typeof fetch;
    }
    return createElement(InsightsScreen);
  }, { me, saved });
  await act(async () => setMe(me));
  await m.settle();
  return { m, asked };
}
const line = (m: { box: Node_ }) => (m.box.all() as Node_[]).find((n) => n.nodeName === 'P' && n.textContent.startsWith('Since '))?.textContent;
const pressed = (m: { box: Node_ }) => byText(m.box, 'button', SWITCH)!.attributes['aria-pressed'];

test('a saved choice is on at the first request, on the button and in the heading line', async (t) => {
  const { m, asked } = await mounted(t, { [ASLEEP_KEY]: '1' });
  assert.equal(asked[0]!.get('asleep'), '1');
  assert.equal(pressed(m), 'true');
  assert.ok(line(m)!.endsWith('the time includes hours a machine slept'));
});

test('nothing saved means off', async (t) => {
  const { m, asked } = await mounted(t);
  assert.equal(asked[0]!.has('asleep'), false);
  assert.equal(pressed(m), 'false');
});

test('pressing stores 1 and pressing again stores the off value', async (t) => {
  const { m } = await mounted(t);
  await press(byText(m.box, 'button', SWITCH));
  await m.settle();
  assert.equal(localStorage.getItem(ASLEEP_KEY), '1');
  assert.equal(pressed(m), 'true');
  await press(byText(m.box, 'button', SWITCH));
  await m.settle();
  assert.notEqual(localStorage.getItem(ASLEEP_KEY), '1');
  assert.equal(pressed(m), 'false');
});

test('a stored value that is not 1 counts as off', async (t) => {
  const { m, asked } = await mounted(t, { [ASLEEP_KEY]: 'yes' });
  assert.equal(asked[0]!.has('asleep'), false);
  assert.equal(pressed(m), 'false');
});
