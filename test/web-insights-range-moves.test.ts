// The Insights time range moves on while the page stays open: once its start was worked out over an hour ago, the next
// answer works it out again and reads once more, so "Last 24 hours" means the last 24 hours. No timer: nothing read,
// nothing moved. The old figures stay, marked busy; a failed read moves nothing; E-ink moves only after "Update now".
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { createMemoryRouter } from 'react-router-dom';
import {
  attemptsMergedShare, costPerMergedTask, failureReasons, mergedPerDay, mergedPerProject, spendByTemplate,
  spendOnUnmergedWork, timeByPhase,
} from '../server/insights.ts';
import type { InsightsData, InsightsAnswer } from '../shared/insights.ts';
import { byText, createElement, eventSources, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { setup } from './helpers/server.ts';
import { until } from './helpers/settle.ts';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { InsightsScreen } = await import('../web/src/screens/insights/InsightsScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { openStream, closeStream } = await import('../web/src/lib/stream.ts');
const { resetAppearance } = await import('../web/src/lib/appearance.ts');

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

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
const figuresBox = (box: Node_) => all(box).find((n) => 'aria-busy' in n.attributes)!;

/**
 * Mounts the screen with a clock the test can move. Every read of the figures is recorded, and the answer to read number
 * n names a project "Answer n", so the heading line says which answer the page rests on.
 */
async function mounted(t: TestContext, { saved = {}, wholeApp = false }: { saved?: Record<string, string>; wholeApp?: boolean } = {}) {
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
          if (failing) return json(500, { error: 'The figures cannot be read.' });
          const share = { projects: [{ projectId: 'p1', name: `Answer ${n}`, basis: 1, note: null, merged: 1, attempts: 1, share: 1 }] };
          const answer: InsightsAnswer = { since: Number(query.get('since')), until: Date.now(), asleep: query.has('asleep'), data: { ...data, share }, jobNames: {} };
          return json(200, answer);
        }
        return inner(url as never, init);
      }) as typeof fetch;
    }
    return wholeApp
      ? createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: ['/insights'] }), children: createElement(App) })
      : createElement(InsightsScreen);
  }, { me, saved });
  if (!wholeApp) {
    await act(async () => setMe(me));
    await act(async () => { openStream(); });
  }
  await m.settle();

  const button = (label: string) => byText(m.box, 'button', label)!;
  return {
    m, button,
    reads: () => asked.length,
    query: (back = 0) => asked[asked.length - 1 - back]!,
    since: (back = 0) => Number(asked[asked.length - 1 - back]!.get('since')),
    later(ms: number) { offset += ms; },
    fail(on: boolean) { failing = on; },
    holdRead(read: number) { let release!: () => void; hold = { read, until: new Promise<void>((r) => { release = r; }) }; return release; },
    async message() {
      await act(async () => { eventSources[0]!.onmessage!({ data: JSON.stringify({ topic: 'tasks', project: 'p1' }) }); });
      await m.settle();
    },
    async press(label: string) { await press(button(label)); await m.settle(); },
    /** The page rests on the answer to the last read. */
    rests() {
      assert.match(m.view(), new RegExp(`Answer ${asked.length} 1 attempt`));
      assert.equal(figuresBox(m.box).attributes['aria-busy'], 'false');
    },
  };
}

/** The last read asks for the `length` before a moment between `from` and now. */
function assertStartsBefore(since: number, length: number, from: number) {
  assert.ok(Number.isInteger(since), 'whole milliseconds');
  assert.ok(since >= Math.floor(from - length) && since <= Date.now() - length, `since ${since} is not ${length} ms before now`);
}

for (const [label, length] of [['Last 24 hours', DAY], ['Last 7 days', 7 * DAY], ['Last 30 days', 30 * DAY]] as const) {
  test(`${label}: 26 hours after opening, a message leads to the range as of now, and the choice stays`, async (t) => {
    const s = await mounted(t);
    await s.press(label);
    const opened = s.since();
    const reads = s.reads();
    s.later(26 * HOUR);
    const from = Date.now();
    await s.message();
    assert.equal(s.reads(), reads + 2, 'the read for the message, and one with the new start');
    assert.equal(s.since(1), opened);
    assertStartsBefore(s.since(), length, from);
    assert.ok(s.query().get('tz'), 'the time zone is still sent');
    s.rests();
    for (const other of ['Last 24 hours', 'Last 7 days', 'Last 30 days']) assert.equal(s.button(other).attributes['aria-pressed'], String(other === label), other);
    assert.ok((s.m.box.ownerDocument as any).activeElement === s.button(label), 'the keyboard stays where it was');
  });
}

test('30 minutes after opening, a message leads to exactly one read with the old start', async (t) => {
  const s = await mounted(t);
  const opened = s.since();
  s.later(30 * MINUTE);
  await s.message();
  assert.equal(s.reads(), 2);
  assert.equal(s.since(), opened);
  s.rests();
});

test('after the range has moved, the next message within the hour leads to one read only', async (t) => {
  const s = await mounted(t);
  s.later(26 * HOUR);
  await s.message();
  assert.equal(s.reads(), 3);
  const moved = s.since();
  s.later(30 * MINUTE);
  await s.message();
  assert.equal(s.reads(), 4);
  assert.equal(s.since(), moved);
  s.rests();
});

test('the old figures stay on the page, marked busy, until the moved range has arrived', async (t) => {
  const s = await mounted(t);
  const release = s.holdRead(3);
  s.later(26 * HOUR);
  await act(async () => { eventSources[0]!.onmessage!({ data: JSON.stringify({ topic: 'tasks' }) }); });
  // Not settle(): it waits for every request, and this one is held back.
  await until(() => s.reads() === 3, 'the read with the new start', { screen: s.m.box });
  assert.match(s.m.view(), /Answer 2 1 attempt/);
  assert.equal(figuresBox(s.m.box).attributes['aria-busy'], 'true');
  release();
  await s.m.settle();
  s.rests();
});

test('a failed read moves nothing; after "Try again" has worked the range is the one of now', async (t) => {
  const s = await mounted(t);
  const opened = s.since();
  s.fail(true);
  s.later(26 * HOUR);
  await s.message();
  assert.equal(s.reads(), 2, 'nothing more by itself');
  assert.equal(s.since(), opened);
  s.fail(false);
  const from = Date.now();
  await s.press('Try again');
  assert.equal(s.reads(), 4);
  assertStartsBefore(s.since(), 7 * DAY, from);
  s.rests();
});

test('the chosen project and the sleeping hours are both in the request for the moved range', async (t) => {
  const s = await mounted(t, { saved: { 'vibmngr-project': 'p1', 'vibmngr-insights-asleep': '1' } });
  const opened = s.since();
  s.later(26 * HOUR);
  await s.message();
  assert.notEqual(s.since(), opened);
  assert.equal(s.query().get('project'), 'p1');
  assert.equal(s.query().get('asleep'), '1');
  assert.equal(s.button('Count the hours a machine slept').attributes['aria-pressed'], 'true');
  s.rests();
});

test('E-ink: nothing is read by itself, and one "Update now" after 26 hours ends with the range of now', async (t) => {
  const s = await mounted(t, { saved: { 'vibmngr-appearance': 'eink' }, wholeApp: true });
  const opened = s.since();
  const reads = s.reads();
  await act(async () => { openStream(); });
  s.later(26 * HOUR);
  await s.m.settle();
  assert.equal(eventSources.length, 0, 'no connection, so no message can lead to a read');
  assert.equal(s.reads(), reads);
  assert.equal(s.since(), opened);
  const from = Date.now();
  await s.press('Update now');
  assert.equal(s.reads(), reads + 2);
  assertStartsBefore(s.since(), 7 * DAY, from);
  s.rests();
});
