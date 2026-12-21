// The Insights screen stays calm while it reads: the old figures stay on screen (marked busy) while a new range is read,
// a stream message about tasks or events makes it read again (another topic does not), and the page title is "Insights".
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import {
  attemptsMergedShare, costPerMergedTask, failureReasons, mergedPerDay, mergedPerProject, spendByTemplate,
  spendOnUnmergedWork, timeByPhase,
} from '../server/insights.ts';
import type { InsightsData, InsightsAnswer } from '../shared/insights.ts';
import { byText, createElement, eventSources, json, mount, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { setup } from './helpers/server.ts';

const { InsightsScreen } = await import('../web/src/screens/insights/InsightsScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { openStream } = await import('../web/src/lib/stream.ts');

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
const all = (box: Node_) => box.all() as Node_[];
const headings = (box: Node_) => all(box).filter((n) => n.nodeName === 'H2').map((n) => n.textContent);
const figuresBox = (box: Node_) => all(box).find((n) => 'aria-busy' in n.attributes)!;

/** Mounts the screen; answers to /api/insights are counted, and each one waits for `hold` when it is set. */
async function mounted(t: TestContext) {
  const data = figures(t);
  const other: InsightsData = { ...data, merged: { ...data.merged, total: 7, basis: 7, note: null } };
  let asked = 0;
  let hold: Promise<void> | null = null;
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  let wrapped = false;
  const m = await mount(t, () => {
    if (!wrapped) {
      wrapped = true;
      const inner = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (String(url).startsWith('/api/insights?')) {
          const n = ++asked;
          if (hold && n > 1) await hold;
          const answer: InsightsAnswer = { since: 0, until: Date.now(), asleep: false, data: n === 1 ? data : other, jobNames: JOBS };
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
  return {
    m, count: () => asked,
    holdNext() { let release!: () => void; hold = new Promise<void>((r) => { release = r; }); return release; },
    send: (message: unknown) => act(async () => { eventSources[0]!.onmessage!({ data: JSON.stringify(message) }); }),
  };
}

test('a new range keeps the old figures on screen, marked busy, until the new ones arrive', async (t) => {
  const s = await mounted(t);
  const before = headings(s.m.box);
  assert.equal(before.length, 4);
  const textBefore = figuresBox(s.m.box).textContent;
  assert.equal(figuresBox(s.m.box).attributes['aria-busy'], 'false');

  const release = s.holdNext();
  const button = byText(s.m.box, 'button', 'Last 30 days')!;
  await act(async () => { props(button).onClick({}); });
  assert.equal(s.count(), 2);
  assert.deepEqual(headings(s.m.box), before, 'the four headings are still there while the new answer is held back');
  assert.equal(figuresBox(s.m.box).attributes['aria-busy'], 'true');
  assert.equal(figuresBox(s.m.box).textContent, textBefore);

  release();
  await s.m.settle();
  assert.equal(figuresBox(s.m.box).attributes['aria-busy'], 'false');
  assert.notEqual(figuresBox(s.m.box).textContent, textBefore, 'the new figures replaced the old');
});

test('a tasks message and an events message each read the figures again; another topic does not', async (t) => {
  const s = await mounted(t);
  assert.equal(s.count(), 1);
  await s.send({ topic: 'loops' });
  await s.m.settle();
  assert.equal(s.count(), 1, 'a loops message leaves the figures alone');
  await s.send({ topic: 'tasks', project: 'N' });
  await s.m.settle();
  assert.equal(s.count(), 2, 'tasks');
  await s.send({ topic: 'events' });
  await s.m.settle();
  assert.equal(s.count(), 3, 'events');
  await s.send({ topic: 'questions' });
  await s.m.settle();
  assert.equal(s.count(), 3, 'a questions message leaves the figures alone');
});

test('the page title heading says exactly Insights', async (t) => {
  const s = await mounted(t);
  const titles = all(s.m.box).filter((n) => n.nodeName === 'H1');
  assert.equal(titles.length, 1);
  assert.equal(titles[0]!.textContent, 'Insights');
});
