// Insights charts: in Simple mode, a title that names the one project is not followed by the name again. Data is hand-built.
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

const TIME = "Where does an attempt's time go?";
const PER_DAY = 'How many merged each day?';
const FAIL = 'Why do attempts fail?';
const SPEND = 'Who spends the money?';
const ALL = [TIME, PER_DAY, FAIL, SPEND];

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

/** The charts' sections by their question, without what a title adds after it. */
async function charts(t: TestContext, d: InsightsData, mode: Mode = 'simple'): Promise<(question: string) => Node_> {
  const m = await mount(t, () => createElement(Charts, { data: d }), { me: null });
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }));
  return (question) => {
    const found = (m.box.all() as Node_[]).find((n) => n.nodeName === 'SECTION' && (n.all() as Node_[]).some((c) => c.nodeName === 'H2' && c.textContent.startsWith(question)));
    assert.ok(found, `no chart "${question}"`);
    return found;
  };
}

const h3s = (section: Node_): string[] => (section.all() as Node_[]).filter((n) => n.nodeName === 'H3').map((n) => n.textContent);

test('Simple with one project: only the chart whose title names no project writes the name', async (t) => {
  const chart = await charts(t, data([NOTCH]));
  for (const q of [TIME, PER_DAY, SPEND]) assert.deepEqual(h3s(chart(q)), [], q);
  assert.deepEqual(h3s(chart(FAIL)), ['Notch']);
  for (const [q, label] of [[TIME, 'Notch: where the time went'], [PER_DAY, 'Notch: merged each day'], [FAIL, 'Notch: why attempts fail'], [SPEND, 'Notch: who spends the money']]) {
    assert.ok((chart(q).all() as Node_[]).some((n) => n.getAttribute('aria-label') === label), label);
  }
});

test('Simple with two projects: every chart names each project', async (t) => {
  const chart = await charts(t, data([NOTCH, KAIJU]));
  for (const q of ALL) assert.deepEqual(h3s(chart(q)), ['Notch', 'Kaiju Planner'], q);
});

test('Advanced with one project: every chart keeps the name with the project id', async (t) => {
  const chart = await charts(t, data([NOTCH]), 'advanced');
  for (const q of ALL) assert.deepEqual(h3s(chart(q)), ['Notch · prj-notch'], q);
});

test('Simple with one project and a note on its spend: the note shows without a name above it', async (t) => {
  const spend = (await charts(t, data([NOTCH], NO_SPEND)))(SPEND);
  assert.deepEqual(h3s(spend), []);
  assert.ok(spend.textContent.includes(NO_SPEND.plain));
});
