// Insights follows the project chosen in the top bar: no choice (or 'all') asks without a project, a chosen project is
// added to the question, and changing the choice asks again.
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
import { createElement, json, mount } from './helpers/web-harness.ts';

const { InsightsScreen } = await import('../web/src/screens/insights/InsightsScreen.tsx');
const { SCOPE_KEY, setScope } = await import('../web/src/lib/scope.ts');
const { setMe } = await import('../web/src/lib/me.ts');

const PROJECT = 'p-chosen';

function figures(t: TestContext): InsightsData {
  const s = setup(); t.after(s.close);
  const r = { since: Date.now() - 7 * 86_400_000, until: Date.now() };
  return {
    merged: mergedPerProject(s.db, r), share: attemptsMergedShare(s.db, r), cost: costPerMergedTask(s.db, r),
    unmerged: spendOnUnmergedWork(s.db, r), time: timeByPhase(s.db, r, { asleep: false }), perDay: mergedPerDay(s.db, r),
    failures: failureReasons(s.db, r), spend: spendByTemplate(s.db, r),
  };
}

async function mounted(t: TestContext, saved: Record<string, string>) {
  const data = figures(t);
  const asked: URLSearchParams[] = [];
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  let wrapped = false;
  const m = await mount(t, () => {
    if (!wrapped) {
      wrapped = true;
      const inner = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (String(url).startsWith('/api/insights?')) {
          asked.push(new URLSearchParams(String(url).split('?')[1]));
          const answer: InsightsAnswer = { since: 0, until: Date.now(), asleep: false, data, jobNames: {} };
          return json(200, answer);
        }
        if (url === '/api/projects') return json(200, { projects: [{ id: PROJECT, values: { name: 'Chosen' } }] });
        return inner(url as never, init);
      }) as typeof fetch;
    }
    return createElement(InsightsScreen);
  }, { me, saved });
  await act(async () => setMe(me));
  await m.settle();
  return { m, asked };
}

test('with no project chosen the question has no project key', async (t) => {
  const { asked } = await mounted(t, {});
  assert.ok(asked.length >= 1);
  for (const q of asked) assert.equal(q.has('project'), false);
});

test('a chosen project is added to the question', async (t) => {
  const { asked } = await mounted(t, { [SCOPE_KEY]: PROJECT });
  assert.ok(asked.length >= 1);
  assert.equal(asked[asked.length - 1]!.get('project'), PROJECT);
});

test('choosing all projects afterwards asks again without a project', async (t) => {
  const { m, asked } = await mounted(t, { [SCOPE_KEY]: PROJECT });
  assert.equal(asked[asked.length - 1]!.get('project'), PROJECT);
  const before = asked.length;
  await act(async () => setScope('all'));
  await m.settle();
  assert.ok(asked.length > before);
  assert.equal(asked[asked.length - 1]!.has('project'), false);
});
