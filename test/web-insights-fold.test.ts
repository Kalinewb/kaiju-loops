// Insights is short: what stands out and the key figures are open, and each chart is folded under its question until
// wanted. A chart the owner opened stays open while another time range or new data is read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import {
  attemptsMergedShare, costPerMergedTask, failureReasons, mergedPerDay, mergedPerProject, spendByTemplate,
  spendOnUnmergedWork, timeByPhase,
} from '../server/insights.ts';
import type { InsightsAnswer, InsightsData } from '../shared/insights.ts';
import { APPEARANCES } from '../shared/api.ts';
import { byText, createElement, eventSources, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { setup } from './helpers/server.ts';

const { InsightsScreen } = await import('../web/src/screens/insights/InsightsScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { refreshAll } = await import('../web/src/lib/resource.ts');
const { openStream, closeStream } = await import('../web/src/lib/stream.ts');
const { resetAppearance } = await import('../web/src/lib/appearance.ts');

test.afterEach(() => { closeStream(); resetAppearance(); });

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const QUESTIONS = ["Where does an attempt's time go?", 'How many merged each day?', 'Why do attempts fail?', 'Who spends the money?'];

function figures(t: TestContext): InsightsData {
  const s = setup(); t.after(s.close);
  const r = { since: Date.now() - 7 * DAY, until: Date.now() };
  return {
    merged: mergedPerProject(s.db, r), share: attemptsMergedShare(s.db, r), cost: costPerMergedTask(s.db, r),
    unmerged: spendOnUnmergedWork(s.db, r), time: timeByPhase(s.db, r, { asleep: false }), perDay: mergedPerDay(s.db, r),
    failures: failureReasons(s.db, r), spend: spendByTemplate(s.db, r),
  };
}

/** Mounts the screen with something that stands out. The answer to read number n has n merged tasks and names them. */
async function insights(t: TestContext, o: { width?: number; appearance?: string } = {}) {
  const data = figures(t);
  let asked = 0;
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  let wrapped = false;
  const saved = o.appearance ? { 'vibmngr-appearance': o.appearance } : undefined;
  const m = await mount(t, () => {
    if (!wrapped) {
      wrapped = true;
      const inner = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (!String(url).startsWith('/api/insights?')) return inner(url as never, init);
        const n = ++asked;
        const groups = [{ group: 'tests', ms: 9 * HOUR, share: 0.9 }, { group: 'building', ms: HOUR, share: 0.1 }];
        const time = { includesAsleep: false, projects: [{ projectId: 'p1', name: 'Shop', basis: n, note: null, totalMs: 10 * HOUR, phases: [], groups }] };
        const answer: InsightsAnswer = {
          since: 0, until: Date.now(), asleep: false, jobNames: {},
          data: { ...data, merged: { total: n, basis: n, note: null, projects: [] }, time: time as never },
        };
        return json(200, answer);
      }) as typeof fetch;
    }
    return createElement(InsightsScreen);
  }, { me, width: o.width, saved });
  await act(async () => setMe(me));
  await act(async () => { openStream(); });
  await m.settle();
  return {
    ...m,
    count: () => asked,
    async range(label: string) {
      await act(async () => { props(byText(m.box, 'button', label)!).onClick({}); });
      await m.settle();
    },
    async live() {
      await act(async () => { eventSources[0]!.onmessage!({ data: JSON.stringify({ topic: 'tasks' }) }); });
      await m.settle();
    },
  };
}

const all = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
const summary = (fold: Node_) => fold.childNodes[0] as Node_;
const titleOf = (fold: Node_) => find(summary(fold), (n) => n.nodeName === 'H2')!.textContent;
const fold = (box: Node_, question: string) => all(box, 'DETAILS').find((d) => titleOf(d).startsWith(question))!;
const isOpen = (d: Node_) => 'open' in d.attributes;
/** What the browser itself does when a summary is pressed, by pointer, Enter or Space. */
async function toggle(d: Node_) {
  await press(summary(d));
  if (isOpen(d)) delete d.attributes.open;
  else d.attributes.open = '';
}

for (const width of [1200, 390]) {
  test(`${width}px: each chart is a fold titled with its question, closed at first`, async (t) => {
    const m = await insights(t, { width });
    const folds = all(m.box, 'DETAILS');
    assert.equal(folds.length, QUESTIONS.length);
    folds.forEach((d, i) => {
      assert.ok(titleOf(d).startsWith(QUESTIONS[i]!), titleOf(d));
      assert.equal(summary(d).nodeName, 'SUMMARY', 'the summary comes first, so the keyboard and a press open it');
      assert.equal(isOpen(d), false, `${titleOf(d)} is closed`);
      assert.equal(props(d).open, undefined, 'the browser keeps whether it is open');
      assert.equal(all(m.box, 'H2').filter((h) => h.textContent === titleOf(d)).length, 1, 'the question is asked once');
    });
    assert.match(fold(m.box, QUESTIONS[0]!).textContent, /Checks and tests90%/, 'the chart is inside its own fold');
    assert.ok(titleOf(folds[0]!).endsWith('(Shop)'), 'the title still names the one project shown');
  });
}

test('the heading line, the time range, what stands out and the key figures are not folded', async (t) => {
  const m = await insights(t);
  const folded = all(m.box, 'DETAILS').map((d) => d.textContent).join(' ');
  for (const shown of ['Since ', 'Last 7 days', 'What stands out', 'Tests are the bottleneck', 'Merged', 'Cost per merged task', 'Attempts that ended in a merge', 'Spent on work that did not merge']) {
    assert.ok(m.view().includes(shown), `${shown} is on the screen`);
    assert.equal(folded.includes(shown), false, `${shown} is not inside a fold`);
  }
});

test('an opened chart stays open when the time range or the live data changes, and its content moves on', async (t) => {
  const m = await insights(t);
  const time = fold(m.box, QUESTIONS[0]!);
  const money = fold(m.box, QUESTIONS[3]!);
  await toggle(time);
  await toggle(money);
  const opened = [true, false, false, true];

  await m.range('Last 30 days');
  assert.equal(m.count(), 2);
  assert.equal(fold(m.box, QUESTIONS[0]!), time, 'the same element, not a new closed one');
  assert.equal(fold(m.box, QUESTIONS[3]!), money);
  assert.deepEqual(all(m.box, 'DETAILS').map(isOpen), opened);
  assert.match(time.textContent, /Rests on 2 recorded stretches of time/);

  await m.live();
  assert.equal(m.count(), 3);
  assert.equal(fold(m.box, QUESTIONS[0]!), time);
  assert.deepEqual(all(m.box, 'DETAILS').map(isOpen), opened);
  assert.match(time.textContent, /Rests on 3 recorded stretches of time/);

  await toggle(time);
  assert.deepEqual(all(m.box, 'DETAILS').map(isOpen), [false, false, false, true]);
});

test('every appearance draws the chart folds from tokens, at least 44 px high', async (t) => {
  for (const appearance of APPEARANCES) {
    await t.test(appearance, async (t) => {
      const m = await insights(t, { appearance });
      if (appearance === 'eink') await act(async () => refreshAll());
      await m.settle();
      const folds = all(m.box, 'DETAILS');
      assert.equal(folds.length, QUESTIONS.length);
      for (const d of folds) {
        assert.equal(isOpen(d), false);
        assert.match(String(props(summary(d)).className), /(^| )min-h-target( |$)/);
      }
    });
  }
});
