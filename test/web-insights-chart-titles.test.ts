// Insights chart titles: with one project shown they name it, and the spend chart adds its total. Data is hand-built.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { InsightsData, Note, ProjectRef } from '../shared/insights.ts';
import type { Mode } from '../shared/api.ts';
import { createElement, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { Charts } = await import('../web/src/screens/insights/Charts.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const NOTCH: ProjectRef = { projectId: 'prj-notch', name: 'Notch' };
const KAIJU: ProjectRef = { projectId: 'prj-kaiju', name: 'Kaiju Planner' };
const NO_SPEND: Note = { code: 'no_spend', tech: 'no priced model_runs', plain: 'Nothing has been spent in this time.' };

function data(projects: readonly ProjectRef[], spendNote: Note | null = null): InsightsData {
  const each = <T extends object>(extra: T) => projects.map((p) => ({ ...p, basis: 1, note: null, ...extra }));
  return {
    merged: { total: 1, basis: 1, note: null, projects: each({ merged: 1 }) },
    share: { projects: each({ merged: 1, attempts: 2, share: 0.5 }) },
    cost: { projects: each({ merged: 1, spentUsd: 20, usdPerTask: 20 }) },
    unmerged: { projects: each({ unmergedUsd: 0, totalUsd: 20 }) },
    time: { includesAsleep: false, projects: each({ totalMs: 0, groups: [], phases: [] }) },
    perDay: { projects: each({ days: [] }) },
    failures: { projects: each({ reasons: [] }) },
    spend: { projects: each({ totalUsd: spendNote ? 0 : 20, templates: [], note: spendNote }) },
  };
}

async function titles(t: TestContext, d: InsightsData, mode: Mode = 'simple'): Promise<string[]> {
  const m = await mount(t, () => createElement(Charts, { data: d }), { me: null });
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }));
  return (m.box.all() as Node_[]).filter((n) => n.nodeName === 'H2').map((n) => n.textContent);
}

const BARE = ["Where does an attempt's time go?", 'How many merged each day?', 'Why do attempts fail?', 'Who spends the money?'];
const NAMED = ["Where does an attempt's time go? (Notch)", 'How many merged each day? (Notch)', 'Why do attempts fail?', 'Who spends the money? (Notch, $20)'];

test('one project is named in the titles, with the total on the spend chart', async (t) => {
  assert.deepEqual(await titles(t, data([NOTCH])), NAMED);
});

test('two projects keep the bare questions', async (t) => {
  assert.deepEqual(await titles(t, data([NOTCH, KAIJU])), BARE);
});

test('a spend figure with a note leaves the total out of the title', async (t) => {
  assert.equal((await titles(t, data([NOTCH], NO_SPEND))).at(-1), 'Who spends the money? (Notch)');
});

test('Advanced gives the same titles, never the project id', async (t) => {
  const shown = await titles(t, data([NOTCH]), 'advanced');
  assert.deepEqual(shown, NAMED);
  assert.equal(shown.join(' ').includes(NOTCH.projectId), false);
});
