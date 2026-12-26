// Insights: the charts the owner opened stay open after a read that failed took the figures away, for as long as the page
// is open. The page says whether sleeping hours count once, and does not explain charts that are folded away.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import {
  attemptsMergedShare, costPerMergedTask, failureReasons, mergedPerDay, mergedPerProject, spendByTemplate,
  spendOnUnmergedWork, timeByPhase,
} from '../server/insights.ts';
import type { InsightsAnswer, InsightsData } from '../shared/insights.ts';
import { byText, createElement, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { setup } from './helpers/server.ts';

const { InsightsScreen } = await import('../web/src/screens/insights/InsightsScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { setScope, ALL_PROJECTS } = await import('../web/src/lib/scope.ts');
const { openStream, closeStream } = await import('../web/src/lib/stream.ts');
const { resetAppearance } = await import('../web/src/lib/appearance.ts');

test.afterEach(() => { setScope(ALL_PROJECTS); closeStream(); resetAppearance(); });

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SLEPT = 'Count the hours a machine slept';
const REASON = 'The figures cannot be read.';
/** The first and the last of the four charts. */
const ENDS = [true, false, false, true];
const CLOSED = [false, false, false, false];

function figures(t: TestContext): InsightsData {
  const s = setup(); t.after(s.close);
  const r = { since: Date.now() - 7 * DAY, until: Date.now() };
  return {
    merged: mergedPerProject(s.db, r), share: attemptsMergedShare(s.db, r), cost: costPerMergedTask(s.db, r),
    unmerged: spendOnUnmergedWork(s.db, r), time: timeByPhase(s.db, r, { asleep: false }), perDay: mergedPerDay(s.db, r),
    failures: failureReasons(s.db, r), spend: spendByTemplate(s.db, r),
  };
}

/** Mounts the screen with one project's time, so that chart's title names the project. */
async function mounted(t: TestContext) {
  const data = figures(t);
  let failing = false;
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  let wrapped = false;
  const m = await mount(t, () => {
    if (!wrapped) {
      wrapped = true;
      const inner = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (String(url) === '/api/projects') return json(200, { projects: [{ id: 'p1', values: { name: 'Shop' } }] });
        if (!String(url).startsWith('/api/insights?')) return inner(url as never, init);
        if (failing) return json(500, { error: REASON });
        const query = new URLSearchParams(String(url).split('?')[1]);
        const asleep = query.has('asleep');
        const groups = [{ group: 'tests', ms: 9 * HOUR, share: 0.9 }, { group: 'building', ms: HOUR, share: 0.1 }];
        const time = { includesAsleep: asleep, projects: [{ projectId: 'p1', name: 'Shop', basis: 20, note: null, totalMs: 10 * HOUR, phases: [], groups }] };
        const answer: InsightsAnswer = {
          since: Number(query.get('since')), until: Date.now(), asleep, jobNames: {}, data: { ...data, time: time as never },
        };
        return json(200, answer);
      }) as typeof fetch;
    }
    return createElement(InsightsScreen);
  }, { me });
  await act(async () => setMe(me));
  await act(async () => { openStream(); });
  await m.settle();

  const folds = () => (m.box.all() as Node_[]).filter((n) => n.nodeName === 'DETAILS');
  const isOpen = (d: Node_) => 'open' in d.attributes;
  return {
    m,
    open: () => folds().map(isOpen),
    /** What the browser does when a summary is pressed: it changes `open` and then fires the toggle event. */
    async toggle(chart: number) {
      const d = folds()[chart]!;
      const open = !isOpen(d);
      if (open) d.attributes.open = '';
      else delete d.attributes.open;
      await act(async () => { props(d).onToggle({ currentTarget: { open } }); });
    },
    fail(on: boolean) { failing = on; },
    async press(label: string) { await press(byText(m.box, 'button', label)!); await m.settle(); },
    async project(id: string) { await act(async () => { setScope(id); }); await m.settle(); },
    gone() {
      assert.match(m.view(), new RegExp(REASON));
      assert.equal(folds().length, 0, 'the charts left with their figures');
    },
  };
}

test('the same charts are open after a range that cannot be read and "Try again"', async (t) => {
  const s = await mounted(t);
  await s.toggle(0);
  await s.toggle(3);
  assert.deepEqual(s.open(), ENDS);
  s.fail(true);
  await s.press('Last 24 hours');
  s.gone();
  s.fail(false);
  await s.press('Try again');
  assert.deepEqual(s.open(), ENDS);
});

test('the same charts are open after going back to the earlier range', async (t) => {
  const s = await mounted(t);
  await s.toggle(0);
  await s.toggle(3);
  s.fail(true);
  await s.press('Last 24 hours');
  s.gone();
  s.fail(false);
  await s.press('Last 7 days');
  assert.deepEqual(s.open(), ENDS);
});

test('the same charts are open after another project could not be read', async (t) => {
  const s = await mounted(t);
  await s.toggle(0);
  await s.toggle(3);
  s.fail(true);
  await s.project('p1');
  s.gone();
  s.fail(false);
  await s.press('Try again');
  assert.deepEqual(s.open(), ENDS);
});

test('a chart opened and closed again comes back closed, and one opened after a failure is remembered too', async (t) => {
  const s = await mounted(t);
  await s.toggle(1);
  await s.toggle(2);
  await s.toggle(1);
  s.fail(true);
  await s.press('Last 24 hours');
  s.fail(false);
  await s.press('Try again');
  assert.deepEqual(s.open(), [false, false, true, false]);
  // A chart that came back open can be closed, and stays so.
  await s.toggle(2);
  s.fail(true);
  await s.press('Last 30 days');
  s.fail(false);
  await s.press('Try again');
  assert.deepEqual(s.open(), CLOSED);
});

test('a page drawn afresh has every chart closed', async (t) => {
  await t.test('open two and leave', async (t) => {
    const s = await mounted(t);
    await s.toggle(0);
    await s.toggle(3);
  });
  await t.test('come back', async (t) => {
    const s = await mounted(t);
    assert.deepEqual(s.open(), CLOSED);
  });
});

test('the page says once whether sleeping hours count, and does not explain the charts', async (t) => {
  const s = await mounted(t);
  const said = () => s.m.view().match(/(includes|leaves out) hours a machine|hours a machine was asleep|asleep is left out/g);
  assert.deepEqual(said(), ['leaves out hours a machine']);
  assert.doesNotMatch(s.m.view(), /Each chart is titled/);
  await s.press(SLEPT);
  assert.deepEqual(said(), ['includes hours a machine']);
  await s.press(SLEPT);
  assert.deepEqual(said(), ['leaves out hours a machine']);
});
