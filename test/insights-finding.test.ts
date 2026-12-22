// The Insights finding box: which project's time is mostly checks and tests, said in one sentence, and the box on the page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { InsightsAnswer, InsightsData, TimeFigures, TimeGroup } from '../shared/insights.ts';
import { insightsFinding, modelWorkShare } from '../shared/insights-finding.ts';
import { createElement, json, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { InsightsScreen } = await import('../web/src/screens/insights/InsightsScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

type P = TimeFigures['projects'][number];
function project(id: string, name: string, parts: Partial<Record<TimeGroup, number>>, note: P['note'] = null): P {
  const groups = (Object.entries(parts) as [TimeGroup, number][]).map(([group, ms]) => ({ group, ms, share: null as number | null }));
  const totalMs = groups.reduce((n, g) => n + g.ms, 0);
  for (const g of groups) g.share = totalMs > 0 ? g.ms / totalMs : null;
  return { projectId: id, name, basis: totalMs > 0 ? 5 : 0, note, totalMs, phases: [], groups };
}
const time = (...projects: P[]): TimeFigures => ({ includesAsleep: false, projects });
const NOTCH = { tests: 450, building: 40, review: 20, waiting: 250, held: 240 };

test('the Notch fixture gives the exact sentence', () => {
  const f = insightsFinding(time(project('p1', 'Notch', NOTCH)));
  assert.ok(f);
  assert.equal(f.projectId, 'p1');
  assert.equal(f.code, 'insight_tests_bottleneck');
  assert.equal(f.plain, "Tests are the bottleneck in Notch. 6% of an attempt's time is model work and 45% is checks and tests.");
  assert.match(f.tech, /tests/);
  assert.match(f.tech, /45%/);
});

test('a project whose largest group is building gives null', () => {
  assert.equal(insightsFinding(time(project('p1', 'A', { building: 500, tests: 450, review: 50 }))), null);
});

test('39% is no finding and 40% is one', () => {
  assert.equal(insightsFinding(time(project('p1', 'A', { tests: 390, building: 300, review: 310 }))), null);
  assert.equal(insightsFinding(time(project('p1', 'A', { tests: 400, building: 300, review: 300 })))?.projectId, 'p1');
});

test('with two such projects the larger tests share wins', () => {
  const f = insightsFinding(time(project('p1', 'A', { tests: 450, building: 550 - 100, review: 100 }), project('p2', 'B', { tests: 600, building: 400 })));
  assert.equal(f?.projectId, 'p2');
});

test('no figures, noted figures, asleep and ties give null', () => {
  assert.equal(insightsFinding(time()), null);
  assert.equal(insightsFinding(time(project('p1', 'A', {}))), null);
  const note = { code: 'x', tech: 'x', plain: 'x' };
  assert.equal(insightsFinding(time(project('p1', 'A', { tests: 900 }, note))), null);
  assert.equal(insightsFinding(time(project('p1', 'A', { asleep: 700, tests: 300 }))), null);
  assert.equal(insightsFinding(time(project('p1', 'A', { tests: 500, building: 500 }))), null);
});

test('the model share is building plus review, null with no time', () => {
  assert.equal(modelWorkShare(project('p1', 'A', NOTCH)), 0.06);
  assert.equal(modelWorkShare(project('p1', 'A', {})), null);
});

const emptyData = (t: TimeFigures): InsightsData => {
  const none = { projects: [] };
  return { merged: { basis: 0, note: null, total: 0, projects: [] }, share: none, cost: none, unmerged: none, time: t, perDay: none, failures: none, spend: none };
};

async function screen(t: import('node:test').TestContext, figures: TimeFigures, mode: 'simple' | 'advanced' = 'simple') {
  const me = { user: { id: 'u1', name: 'Owner' }, mode, setup: 'guided' } as const;
  let wrapped = false;
  const m = await mount(t, () => {
    if (!wrapped) {
      wrapped = true;
      const inner = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (String(url).startsWith('/api/insights?')) {
          const answer: InsightsAnswer = { since: 0, until: Date.now(), asleep: false, data: emptyData(figures), jobNames: {} };
          return json(200, answer);
        }
        return inner(url as never, init);
      }) as typeof fetch;
    }
    return createElement(InsightsScreen);
  }, { me });
  await act(async () => setMe(me));
  await m.settle();
  return m;
}
const box = (m: { box: Node_ }) => (m.box.all() as Node_[]).find((n) => n.attributes['aria-label'] === 'What stands out');

test('the box is on the page above the charts with the sentence', async (t) => {
  const m = await screen(t, time(project('p1', 'Notch', NOTCH)));
  const b = box(m);
  assert.ok(b);
  assert.ok(b.textContent.includes("Tests are the bottleneck in Notch. 6% of an attempt's time is model work and 45% is checks and tests."));
  assert.doesNotMatch(b.textContent, /group tests/);
  const all = m.box.all() as Node_[];
  const charts = all.find((n) => n.nodeName === 'H2' && n.textContent === "Where does an attempt's time go? (Notch)");
  assert.ok(charts);
  assert.ok(all.indexOf(b) < all.indexOf(charts));
  assert.equal(all.filter((n) => n.nodeName === 'BUTTON' && b.all().includes(n)).length, 0);
});

test('Advanced also shows the technical wording', async (t) => {
  const m = await screen(t, time(project('p1', 'Notch', NOTCH)), 'advanced');
  assert.match(box(m)!.textContent, /group tests/);
});

test('the box is absent when there is no finding', async (t) => {
  const m = await screen(t, time(project('p1', 'Notch', { building: 900, tests: 100 })));
  assert.equal(box(m), undefined);
});
