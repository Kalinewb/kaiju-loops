// The Insights heading line: since when, attempts per project, whether sleeping hours count; and the switch for them.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import {
  attemptsMergedShare, costPerMergedTask, failureReasons, mergedPerDay, mergedPerProject, spendByTemplate,
  spendOnUnmergedWork, timeByPhase,
} from '../server/insights.ts';
import type { InsightsData, InsightsAnswer } from '../shared/insights.ts';
import { byText, createElement, json, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { setup } from './helpers/server.ts';

const { InsightsScreen } = await import('../web/src/screens/insights/InsightsScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const DAY = 86_400_000;
const SINCE = Date.UTC(2026, 11, 15, 12);

function figures(t: TestContext, attempts: number[]): InsightsData {
  const s = setup(); t.after(s.close);
  const r = { since: Date.now() - 7 * DAY, until: Date.now() };
  const share = attemptsMergedShare(s.db, r);
  const names = ['Notch', 'Kaiju Planner'];
  const projects = attempts.map((n, i) => ({ projectId: `p${i}`, name: names[i]!, basis: n, note: null, merged: 0, attempts: n, share: null }));
  return {
    merged: mergedPerProject(s.db, r), share: { ...share, projects } as never, cost: costPerMergedTask(s.db, r),
    unmerged: spendOnUnmergedWork(s.db, r), time: timeByPhase(s.db, r, { asleep: false }), perDay: mergedPerDay(s.db, r),
    failures: failureReasons(s.db, r), spend: spendByTemplate(s.db, r),
  };
}

async function mounted(t: TestContext, attempts: number[], since = SINCE) {
  const data = figures(t, attempts);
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
          const answer: InsightsAnswer = { since, until: Date.now(), asleep: q.get('asleep') === '1', data, jobNames: {} };
          return json(200, answer);
        }
        return inner(url as never, init);
      }) as typeof fetch;
    }
    return createElement(InsightsScreen);
  }, { me });
  await act(async () => setMe(me));
  await m.settle();
  return { m, asked };
}
const line = (m: { box: Node_ }) => (m.box.all() as Node_[]).find((n) => n.nodeName === 'P' && n.textContent.startsWith('Since '))?.textContent;
const SWITCH = 'Count the hours a machine slept';

test('the default request has no asleep and the line says the time leaves out sleeping hours', async (t) => {
  const { m, asked } = await mounted(t, [174, 165]);
  assert.equal(asked[0]!.has('asleep'), false);
  assert.match(line(m)!, /^Since 1[45] Dec · /);
  assert.ok(line(m)!.endsWith('the time leaves out hours a machine slept'));
});

test('two projects give each name with its attempts', async (t) => {
  const { m } = await mounted(t, [174, 165]);
  assert.ok(line(m)!.includes(' · Notch 174 attempts, Kaiju Planner 165 attempts · '));
});

test('one attempt reads 1 attempt', async (t) => {
  const { m } = await mounted(t, [1]);
  assert.ok(line(m)!.includes(' · Notch 1 attempt · '));
});

test('no project reads no attempts yet', async (t) => {
  const { m } = await mounted(t, []);
  assert.ok(line(m)!.includes(' · no attempts yet · '));
});

test('the button sends asleep=1 and the line then says the time includes sleeping hours', async (t) => {
  const { m, asked } = await mounted(t, [174]);
  const b = byText(m.box, 'button', SWITCH)!;
  assert.ok(b);
  assert.equal(b.attributes['aria-pressed'], 'false');
  assert.match(String(b.attributes.class ?? b.attributes.className ?? ''), /min-h-target/);
  await act(async () => { (b as any)[Object.keys(b).find((k) => k.startsWith('__reactProps'))!].onClick({}); });
  await m.settle();
  assert.equal(asked.at(-1)!.get('asleep'), '1');
  assert.equal(byText(m.box, 'button', SWITCH)!.attributes['aria-pressed'], 'true');
  assert.ok(line(m)!.endsWith('the time includes hours a machine slept'));
});

test('a September day reads Sep, not Sept', async (t) => {
  const { m } = await mounted(t, [174], Date.UTC(2026, 8, 15, 12));
  assert.match(line(m)!, /^Since 1[456] Sep · /);
});
