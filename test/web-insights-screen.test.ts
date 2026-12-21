// The Insights screen: it reads /api/insights for the chosen time range, draws the charts from the answer, keeps the old
// figures while a new range is read, says a failure in the server's words with a retry, and shows no ids in Simple.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import {
  attemptsMergedShare, costPerMergedTask, failureReasons, mergedPerDay, mergedPerProject, spendByTemplate,
  spendOnUnmergedWork, timeByPhase,
} from '../server/insights.ts';
import type { InsightsData, InsightsAnswer } from '../shared/insights.ts';
import { byText, createElement, json, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { setup } from './helpers/server.ts';

const { InsightsScreen } = await import('../web/src/screens/insights/InsightsScreen.tsx');
const { Charts } = await import('../web/src/screens/insights/Charts.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const DAY = 86_400_000;
const JOBS = { engineer: 'Engineers' };

function figures(t: TestContext): InsightsData {
  const s = setup(); t.after(s.close);
  const r = { since: Date.now() - 7 * DAY, until: Date.now() };
  return {
    merged: mergedPerProject(s.db, r), share: attemptsMergedShare(s.db, r), cost: costPerMergedTask(s.db, r),
    unmerged: spendOnUnmergedWork(s.db, r), time: timeByPhase(s.db, r, { asleep: false }), perDay: mergedPerDay(s.db, r),
    failures: failureReasons(s.db, r), spend: spendByTemplate(s.db, r),
  };
}
const headings = (box: Node_) => (box.all() as Node_[]).filter((n) => n.nodeName === 'H2').map((n) => n.textContent);

/** The headings the charts write for this answer, taken from Charts itself. */
async function chartHeadings(t: TestContext, data: InsightsData) {
  const m = await mount(t, () => createElement(Charts, { data, jobNames: JOBS }), { me: null });
  return headings(m.box);
}

async function mounted(t: TestContext, o: { failFirst?: boolean; mode?: 'simple' | 'advanced' } = {}) {
  const data = figures(t);
  const asked: URLSearchParams[] = [];
  let failed = !o.failFirst;
  const me = { user: { id: 'u1', name: 'Owner' }, mode: o.mode ?? 'simple', setup: 'guided' } as const;
  // The answer is in place before the screen is drawn: wrap the fetch the harness installs.
  let wrapped = false;
  const m = await mount(t, () => {
    if (!wrapped) {
      wrapped = true;
      const inner = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (String(url).startsWith('/api/insights?')) {
          asked.push(new URLSearchParams(String(url).split('?')[1]));
          if (!failed) { failed = true; return json(500, { error: 'The figures could not be read just now.' }); }
          const answer: InsightsAnswer = { since: 0, until: Date.now(), asleep: false, data, jobNames: JOBS };
          return json(200, answer);
        }
        return inner(url as never, init);
      }) as typeof fetch;
    }
    return createElement(InsightsScreen);
  }, { me });
  await act(async () => setMe(me));
  await m.settle();
  return { m, data, asked };
}
const range = (m: { box: Node_ }, label: string) => byText(m.box, 'button', label)!;

test('the screen asks for the last 7 days with a time zone and draws the charts from the answer', async (t) => {
  const before = Date.now();
  const { m, data, asked } = await mounted(t);
  assert.equal(asked.length, 1);
  const since = Number(asked[0]!.get('since'));
  assert.ok(Number.isInteger(since));
  assert.ok(Math.abs(since - (before - 7 * DAY)) < 60_000);
  assert.equal(asked[0]!.get('tz'), Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.equal(asked[0]!.has('project'), false);
  const expected = await chartHeadings(t, data);
  assert.equal(expected.length, 4);
  const shown = headings(m.box);
  for (const h of expected) assert.ok(shown.includes(h), h);
  assert.ok(shown.includes('Insights') || m.view().includes('Insights'));
  assert.equal(m.view().includes('No figures yet.'), false);
});

test('three range buttons, 7 days chosen first; choosing 30 days asks again with an earlier start and moves the mark', async (t) => {
  const { m, asked } = await mounted(t);
  const labels = ['Last 24 hours', 'Last 7 days', 'Last 30 days'];
  for (const l of labels) assert.ok(range(m, l), l);
  const group = (m.box.all() as Node_[]).find((n) => n.attributes.role === 'group' && n.attributes['aria-label']);
  assert.ok(group);
  assert.equal(range(m, 'Last 7 days').attributes['aria-pressed'], 'true');
  assert.equal(range(m, 'Last 30 days').attributes['aria-pressed'], 'false');
  const first = Number(asked[0]!.get('since'));
  await act(async () => { (range(m, 'Last 30 days') as any)[Object.keys(range(m, 'Last 30 days')).find((k) => k.startsWith('__reactProps'))!].onClick({}); });
  await m.settle();
  assert.equal(asked.length, 2);
  assert.ok(Number(asked[1]!.get('since')) < first);
  assert.equal(range(m, 'Last 30 days').attributes['aria-pressed'], 'true');
  assert.equal(range(m, 'Last 7 days').attributes['aria-pressed'], 'false');
  assert.equal(headings(m.box).length, 4);
});

test('a failed read shows the server\'s sentence, and the retry button reads again and shows the charts', async (t) => {
  const { m, data, asked } = await mounted(t, { failFirst: true });
  assert.match(m.view(), /The figures could not be read just now\./);
  assert.equal(headings(m.box).length, 0);
  const retry = byText(m.box, 'button', 'Try again');
  assert.ok(retry);
  await act(async () => { (retry as any)[Object.keys(retry!).find((k) => k.startsWith('__reactProps'))!].onClick({}); });
  await m.settle();
  assert.equal(asked.length, 2);
  assert.equal(m.view().includes('could not be read'), false);
  const expected = await chartHeadings(t, data);
  for (const h of expected) assert.ok(headings(m.box).includes(h), h);
});

test('in Simple mode no ids or code names appear', async (t) => {
  const { m } = await mounted(t);
  const view = m.view();
  assert.doesNotMatch(view, /\b[a-z]+_[a-z_]+\b/);
  assert.doesNotMatch(view, /\b(?:p|t|a)_[0-9a-f]{6,}\b/);
});
