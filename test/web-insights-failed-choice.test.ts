// Insights: figures belong to the pressed buttons. When another range, project or sleeping-hours choice cannot be read,
// the old figures, their heading line and "What stands out" leave; a failed re-read of the same choice keeps them. The
// heading of the 24-hour range also says from what time.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import {
  attemptsMergedShare, costPerMergedTask, failureReasons, mergedPerDay, mergedPerProject, spendByTemplate,
  spendOnUnmergedWork, timeByPhase,
} from '../server/insights.ts';
import type { InsightsData, InsightsAnswer } from '../shared/insights.ts';
import { dayMonth } from '../shared/day-month.ts';
import { timeOfDay } from '../shared/time-of-day.ts';
import { byText, createElement, eventSources, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { setup } from './helpers/server.ts';
import { until } from './helpers/settle.ts';

const { InsightsScreen } = await import('../web/src/screens/insights/InsightsScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { setScope } = await import('../web/src/lib/scope.ts');
const { openStream, closeStream } = await import('../web/src/lib/stream.ts');
const { resetAppearance } = await import('../web/src/lib/appearance.ts');

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SLEPT = 'Count the hours a machine slept';
const REASON = 'The figures cannot be read.';

test.afterEach(() => { closeStream(); resetAppearance(); });

function figures(t: TestContext): InsightsData {
  const s = setup(); t.after(s.close);
  const r = { since: Date.now() - 7 * DAY, until: Date.now() };
  return {
    merged: mergedPerProject(s.db, r), share: attemptsMergedShare(s.db, r), cost: costPerMergedTask(s.db, r),
    unmerged: spendOnUnmergedWork(s.db, r), time: timeByPhase(s.db, r, { asleep: false }), perDay: mergedPerDay(s.db, r),
    failures: failureReasons(s.db, r), spend: spendByTemplate(s.db, r),
  };
}
const all = (box: Node_) => box.all() as Node_[];

/** Mounts the screen. The answer to read number n names a project "Answer n" and always has something that stands out. */
async function mounted(t: TestContext) {
  const realNow = Date.now;
  let offset = 0;
  t.mock.method(Date, 'now', () => realNow() + offset);
  const data = figures(t);
  const asked: URLSearchParams[] = [];
  let failing = false;
  let hold: { read: number; until: Promise<void> } | null = null;
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  let wrapped = false;
  const m = await mount(t, () => {
    if (!wrapped) {
      wrapped = true;
      const inner = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (String(url) === '/api/projects') return json(200, { projects: [{ id: 'p1', values: { name: 'Shop' } }] });
        if (String(url).startsWith('/api/insights?')) {
          const query = new URLSearchParams(String(url).split('?')[1]);
          const n = asked.push(query);
          if (hold?.read === n) await hold.until;
          if (failing) return json(500, { error: REASON });
          const share = { projects: [{ projectId: 'p1', name: `Answer ${n}`, basis: 1, note: null, merged: 1, attempts: 1, share: 1 }] };
          const groups = [{ group: 'tests', ms: 9 * HOUR, share: 0.9 }, { group: 'building', ms: HOUR, share: 0.1 }];
          const time = { includesAsleep: false, projects: [{ projectId: 'p1', name: 'Shop', basis: 20, note: null, totalMs: 10 * HOUR, phases: [], groups }] };
          const answer: InsightsAnswer = {
            since: Number(query.get('since')), until: Date.now(), asleep: query.has('asleep'), jobNames: {},
            data: { ...data, share, time: time as never },
            testRuns: [{ projectId: 'p1', machineId: 'm1', machineName: 'Box', testSlots: 1 }] as never,
          };
          return json(200, answer);
        }
        return inner(url as never, init);
      }) as typeof fetch;
    }
    return createElement(InsightsScreen);
  }, { me });
  await act(async () => setMe(me));
  await act(async () => { openStream(); });
  await m.settle();

  const button = (label: string) => byText(m.box, 'button', label)!;
  const heading = () => all(m.box).find((n) => n.nodeName === 'P' && n.textContent.startsWith('Since '))?.textContent;
  const stands = () => all(m.box).find((n) => n.attributes['aria-label'] === 'What stands out');
  const busy = () => all(m.box).find((n) => 'aria-busy' in n.attributes)?.attributes['aria-busy'];
  return {
    m, button, heading, stands, busy,
    reads: () => asked.length,
    since: () => Number(asked.at(-1)!.get('since')),
    later(ms: number) { offset += ms; },
    fail(on: boolean) { failing = on; },
    holdRead(read: number) { let release!: () => void; hold = { read, until: new Promise<void>((r) => { release = r; }) }; return release; },
    async message() {
      await act(async () => { eventSources[0]!.onmessage!({ data: JSON.stringify({ topic: 'tasks', project: 'p1' }) }); });
      await m.settle();
    },
    async press(label: string) { await press(button(label)); await m.settle(); },
    /** The figures of answer n stand, with their heading line and what stands out. */
    shows(n: number) {
      assert.match(heading()!, new RegExp(`Answer ${n} 1 attempt`));
      assert.ok(stands(), 'What stands out');
      assert.equal(busy(), 'false');
    },
    /** The reason and the one fix stand where the figures were. */
    gone() {
      assert.match(m.view(), new RegExp(REASON));
      assert.ok(button('Try again'));
      assert.equal(heading(), undefined, 'no "Since" line');
      assert.equal(stands(), undefined);
      assert.equal(busy(), undefined, 'no figures');
      assert.doesNotMatch(m.view(), /Answer \d/);
    },
  };
}

test('another range that cannot be read takes the old figures away, and "Try again" brings its own', async (t) => {
  const s = await mounted(t);
  s.shows(1);
  s.fail(true);
  await s.press('Last 24 hours');
  s.gone();
  assert.equal(s.button('Last 24 hours').attributes['aria-pressed'], 'true');
  s.fail(false);
  await s.press('Try again');
  s.shows(s.reads());
  assert.doesNotMatch(s.m.view(), new RegExp(REASON));
});

test('another project that cannot be read takes the old figures away', async (t) => {
  const s = await mounted(t);
  s.fail(true);
  await act(async () => { setScope('p1'); });
  await s.m.settle();
  s.gone();
});

test('the sleeping-hours switch that cannot be read takes the old figures away', async (t) => {
  const s = await mounted(t);
  s.fail(true);
  await s.press(SLEPT);
  s.gone();
  assert.equal(s.button(SLEPT).attributes['aria-pressed'], 'true');
});

test('a failed re-read of the same choice keeps the figures and shows the reason, also after the range has moved on', async (t) => {
  const s = await mounted(t);
  s.fail(true);
  await s.message();
  assert.match(s.m.view(), new RegExp(REASON));
  s.shows(1);
  // The range moves on only with an answer: one read works, over an hour late, and the read with the new start fails.
  s.fail(false);
  const opened = s.since();
  const release = s.holdRead(s.reads() + 2);
  s.later(26 * HOUR);
  const next = s.reads() + 1;
  await act(async () => { eventSources[0]!.onmessage!({ data: JSON.stringify({ topic: 'tasks' }) }); });
  await until(() => s.reads() === next + 1, 'the read with the new start', { screen: s.m.box });
  assert.notEqual(s.since(), opened);
  s.fail(true);
  release();
  await s.m.settle();
  assert.match(s.m.view(), new RegExp(REASON));
  s.shows(next);
});

test('going back from the failed choice to 7 days with reads that work shows the 7-day figures', async (t) => {
  const s = await mounted(t);
  s.fail(true);
  await s.press('Last 24 hours');
  s.gone();
  s.fail(false);
  await s.press('Last 7 days');
  s.shows(s.reads());
  assert.doesNotMatch(s.m.view(), new RegExp(REASON));
});

test('only the 24-hour heading names the time, and it follows the figures, not the button', async (t) => {
  const s = await mounted(t);
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const dayOnly = () => assert.equal(s.heading()!.split(' · ')[0], `Since ${dayMonth(s.since(), tz)}`);
  dayOnly();
  const week = s.heading();
  const release = s.holdRead(2);
  await press(s.button('Last 24 hours'));
  await until(() => s.reads() === 2, 'the 24-hour read', { screen: s.m.box });
  assert.equal(s.heading(), week);
  assert.equal(s.busy(), 'true');
  release();
  await s.m.settle();
  assert.equal(s.heading()!.split(' · ')[0], `Since ${dayMonth(s.since(), tz)}, ${timeOfDay(s.since())}`);
  await s.press('Last 30 days');
  dayOnly();
});
