// Coming back to an address whose last read failed reads it once more, so an old failure is not shown after the fault has
// passed. Only the first component to show it asks, and a read that worked is not asked again.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import {
  attemptsMergedShare, costPerMergedTask, failureReasons, mergedPerDay, mergedPerProject, spendByTemplate,
  spendOnUnmergedWork, timeByPhase,
} from '../server/insights.ts';
import type { InsightsAnswer } from '../shared/insights.ts';
import { byText, createElement, json, mount, press } from './helpers/web-harness.ts';
import { setup } from './helpers/server.ts';

const { useResource, refreshAll } = await import('../web/src/lib/resource.ts');
const { InsightsScreen } = await import('../web/src/screens/insights/InsightsScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { resetAppearance } = await import('../web/src/lib/appearance.ts');

test.afterEach(() => { resetAppearance(); });

type Which = 'a' | 'b';

function Show({ url }: { url: string }) {
  const r = useResource<{ n: number }[]>(url);
  return createElement('p', null, r.state === 'ready' ? `ready ${r.data!.map((x) => x.n).join(',')}${r.error ? ` but ${r.error}` : ''}` : r.state === 'error' ? `error: ${r.error}` : r.state);
}

/** A screen that shows address A or B, and on request a second component for A beside the first. */
async function switcher(t: TestContext, name: string) {
  const url = { a: `/api/${name}-a`, b: `/api/${name}-b` };
  let show!: (which: Which) => void;
  let second!: () => void;
  function Switcher() {
    const [which, setWhich] = useState<Which>('a');
    const [two, setTwo] = useState(false);
    show = setWhich; second = () => setTwo(true);
    return createElement('div', null, createElement(Show, { url: url[which] }), two && createElement(Show, { url: url.a }));
  }
  let working = false;
  let held: Promise<void> | null = null;
  const m = await mount(t, () => createElement(Switcher), { me: null });
  m.net.on(`GET ${url.a}`, async () => { await held; return working ? [{ n: 1 }] : json(500, { error: 'A cannot be read.' }); });
  m.net.on(`GET ${url.b}`, () => [{ n: 2 }]);
  // The first read went out before the routes were in place; read again so A has failed with its own words.
  await act(async () => refreshAll());
  await m.settle();
  return {
    m,
    asked: () => m.net.sent.filter((s) => s.path === url.a).length,
    work(on: boolean) { working = on; },
    hold() { let release!: () => void; held = new Promise<void>((r) => { release = r; }); return release; },
    /** Switches the address without waiting for the answers. */
    async switchTo(which: Which) { await act(async () => show(which)); },
    async show(which: Which) { await act(async () => show(which)); await m.settle(); },
    async second() { await act(async () => second()); await m.settle(); },
  };
}

test('coming back to a failed address asks exactly once more, keeps the failure meanwhile, and shows the data', async (t) => {
  const s = await switcher(t, 'back');
  assert.equal(s.m.view(), 'error: A cannot be read.');
  await s.show('b');
  s.work(true);
  const before = s.asked();
  const release = s.hold();
  await s.switchTo('a');
  assert.equal(s.asked(), before + 1);
  assert.equal(s.m.view(), 'error: A cannot be read.', 'nothing flashes while it is read');
  release();
  await s.m.settle();
  assert.equal(s.m.view(), 'ready 1');
  assert.equal(s.asked(), before + 1);
});

test('when it still fails, one more request and then none', async (t) => {
  const s = await switcher(t, 'still');
  await s.show('b');
  const before = s.asked();
  await s.show('a');
  await s.m.settle();
  assert.equal(s.asked(), before + 1);
  assert.equal(s.m.view(), 'error: A cannot be read.');
});

test('an address that worked is not read again', async (t) => {
  const s = await switcher(t, 'worked');
  s.work(true);
  await act(async () => refreshAll());
  await s.m.settle();
  const before = s.asked();
  await s.show('b');
  await s.show('a');
  assert.equal(s.asked(), before);
  assert.equal(s.m.view(), 'ready 1');
});

test('older data beside a failure is read again on coming back', async (t) => {
  const s = await switcher(t, 'older');
  s.work(true);
  await act(async () => refreshAll());
  await s.m.settle();
  s.work(false);
  await act(async () => refreshAll());
  await s.m.settle();
  assert.equal(s.m.view(), 'ready 1 but A cannot be read.');
  await s.show('b');
  s.work(true);
  const before = s.asked();
  await s.show('a');
  assert.equal(s.asked(), before + 1);
  assert.equal(s.m.view(), 'ready 1');
});

test('a second component for an address that is still shown does not ask again', async (t) => {
  const s = await switcher(t, 'two');
  const before = s.asked();
  await s.second();
  assert.equal(s.asked(), before);
  assert.equal(s.m.view(), 'error: A cannot be read.'.repeat(2));
});

test('Insights: the sleeping-hours switch turned on again after a fault shows the figures without "Try again"', async (t) => {
  const db = setup(); t.after(db.close);
  const range = { since: Date.now() - 7 * 86_400_000, until: Date.now() };
  const data = {
    merged: mergedPerProject(db.db, range), share: attemptsMergedShare(db.db, range), cost: costPerMergedTask(db.db, range),
    unmerged: spendOnUnmergedWork(db.db, range), time: timeByPhase(db.db, range, { asleep: false }), perDay: mergedPerDay(db.db, range),
    failures: failureReasons(db.db, range), spend: spendByTemplate(db.db, range),
  };
  let failing = false;
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  let wrapped = false;
  const m = await mount(t, () => {
    if (!wrapped) {
      wrapped = true;
      const inner = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (String(url) === '/api/projects') return json(200, { projects: [] });
        if (String(url) === '/api/sample') return json(200, { present: false });
        if (String(url).startsWith('/api/insights?')) {
          if (failing) return json(500, { error: 'The figures cannot be read.' });
          const query = new URLSearchParams(String(url).split('?')[1]);
          const answer: InsightsAnswer = { since: Number(query.get('since')), until: Date.now(), asleep: query.has('asleep'), jobNames: {}, data };
          return json(200, answer);
        }
        return inner(url as never, init);
      }) as typeof fetch;
    }
    return createElement(InsightsScreen);
  }, { me });
  await act(async () => setMe(me));
  await m.settle();
  const toggle = async () => { await press(byText(m.box, 'button', 'Count the hours a machine slept')); await m.settle(); };

  failing = true;
  await toggle();
  assert.ok(byText(m.box, 'button', 'Try again'));
  await toggle();
  failing = false;
  await toggle();
  assert.ok(!byText(m.box, 'button', 'Try again'), 'no "Try again"');
  assert.doesNotMatch(m.view(), /cannot be read/);
  assert.match(m.view(), /the time includes hours a machine slept/);
});
