// A failed read offers both wordings on Insights, Ask, Loops and the Loop page: Simple mode shows the plain sentence with
// the technical text one press away, Advanced mode the other way round. Every section here is drawn in both modes, so
// each is tested in both. Each is drawn on its own, so the one alert on the page is its own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import type { ReactElement } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { Mode } from '../shared/api.ts';
import type { ProviderEntry } from '../shared/providers.ts';
import {
  attemptsMergedShare, costPerMergedTask, failureReasons, mergedPerDay, mergedPerProject, spendByTemplate,
  spendOnUnmergedWork, timeByPhase,
} from '../server/insights.ts';
import type { InsightsData } from '../shared/insights.ts';
import { setup } from './helpers/server.ts';

const { InsightsScreen } = await import('../web/src/screens/insights/InsightsScreen.tsx');
const { Ask } = await import('../web/src/screens/now/Ask.tsx');
const { LoopSettings } = await import('../web/src/screens/loop/LoopSettings.tsx');
const { Checks } = await import('../web/src/screens/loop/Checks.tsx');
const { Approvals } = await import('../web/src/screens/loop/Approvals.tsx');
const { StageRisk } = await import('../web/src/screens/loop/StageRisk.tsx');
const { Machines } = await import('../web/src/screens/loops/Machines.tsx');
const { LoopsScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ProviderModels } = await import('../web/src/screens/loops/ProviderModels.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

const PLAIN = 'The server is away just now.';
const TECH = 'database is locked (SQLITE_BUSY)';
const MODES: readonly Mode[] = ['simple', 'advanced'];

interface Screen {
  name: string;
  /** The read that fails, matched from the start of the address. */
  url: string;
  answer: object | ((t: TestContext) => object);
  /** Words the screen's own content holds once its read is answered. */
  drawn: string;
  element: () => ReactElement;
  /** What has to be pressed before the screen reads. */
  open?: string;
  /** Other reads the screen makes once the failed one is answered. */
  others?: Record<string, object>;
}

const provider: ProviderEntry = {
  id: 'p', kind: 'openai-compat', name: 'Router', how: 'OpenAI-compatible address', connected: false, machines: 0, hasKey: true, usedBy: 0,
  status: { code: 'provider_needs_key', tech: 'no key kept', plain: 'Needs a key.' }, note: null,
};

/** Real figures of an empty store, so the screen can draw them. */
function figures(t: TestContext): InsightsData {
  const s = setup(); t.after(s.close);
  const r = { since: Date.now() - 7 * 86_400_000, until: Date.now() };
  return {
    merged: mergedPerProject(s.db, r), share: attemptsMergedShare(s.db, r), cost: costPerMergedTask(s.db, r),
    unmerged: spendOnUnmergedWork(s.db, r), time: timeByPhase(s.db, r, { asleep: false }), perDay: mergedPerDay(s.db, r),
    failures: failureReasons(s.db, r), spend: spendByTemplate(s.db, r),
  };
}

const INSIGHTS: Screen = {
  name: 'Insights', url: '/api/insights?',
  answer: (t) => ({ since: 0, until: Date.now(), asleep: false, jobNames: {}, data: figures(t) }),
  drawn: "Where does an attempt's time go?",
  element: () => createElement(InsightsScreen),
};
const ASK: Screen = {
  name: 'Ask', url: '/api/ask?', answer: { q: 'waiting', lead: { tech: 'Nothing is waiting.', plain: 'Nothing is waiting.' }, groups: [] },
  drawn: 'Nothing is waiting.',
  element: () => createElement(Ask, { since: 0 }), open: 'Why is it waiting?',
};
const SECTIONS: Screen[] = [
  { name: 'the Loop page settings', drawn: 'Product team', url: '/api/loops/p1/settings', answer: { values: { preset_id: 'product', goal: 'steady' }, choices: { presets: [{ value: 'product', label: 'Product team' }] } }, element: () => createElement(LoopSettings, { project: 'p1' }) },
  { name: 'the checks', drawn: 'How it is tested', url: '/api/projects/p1/checks', answer: { static: [], full: [], timeout_s: 600 }, element: () => createElement(Checks, { project: 'p1' }) },
  { name: 'the approvals', drawn: 'What waits for your OK', url: '/api/projects/p1/approvals', answer: { approvals: ['high_risk'] }, element: () => createElement(Approvals, { project: 'p1' }) },
  { name: 'the stage', drawn: 'Stage and risk', url: '/api/projects', answer: { projects: [{ id: 'p1', values: { stage: 'development' } }] }, element: () => createElement(StageRisk, { project: 'p1' }) },
];
const MACHINES: Screen = { name: 'the machines', url: '/api/machines', answer: { machines: [] }, drawn: 'No machine has joined yet.', element: () => createElement(Machines) };
const LOOPS: Screen = {
  name: 'the loops', url: '/api/loops', answer: { loops: [] }, drawn: 'No loops yet.', element: () => createElement(LoopsScreen),
  others: { '/api/projects': { projects: [], choices: { machines: [] } }, '/api/providers': { providers: [], people: 0 }, '/api/machines': { machines: [] } },
};
const MODELS: Screen = {
  name: 'the models of a provider', url: '/api/providers/p/models', answer: { models: [] }, drawn: 'Save models',
  element: () => createElement(ProviderModels, { p: provider, reload: () => {} }), open: 'Models',
};

const alerts = (box: Node_) => (box.all() as Node_[]).filter((n) => n.attributes.role === 'alert');

/** Draws the screen once its read is answered by `down`: true fails it with both texts. */
async function draw(t: TestContext, screen: Screen, mode: Mode, down: () => boolean) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? screen.element() : null; }
  const router = createMemoryRouter([{ path: '*', element: createElement(Later) }]);
  const me = { user: { id: 'u', name: 'O' }, mode, setup: 'guided' } as const;
  const m = await mount(t, () => createElement(RouterProvider, { router }), { me });
  for (const [url, answer] of Object.entries(screen.others ?? {})) m.net.on(`GET ${url}`, () => answer);
  // Some addresses carry a time, so the failing read is matched by how it starts.
  const answer = typeof screen.answer === 'function' ? screen.answer(t) : screen.answer;
  const inner = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const at = String(url);
    if (screen.url.endsWith('?') ? at.startsWith(screen.url) : at === screen.url) {
      m.net.sent.push({ method: 'GET', path: at, body: undefined });
      return down() ? json(500, { error: PLAIN, tech: TECH }) : json(200, answer);
    }
    return inner(url as never, init);
  }) as typeof fetch;
  await act(async () => { setMe(me); show(true); });
  await m.settle();
  if (screen.open) { await press(byText(m.box, 'button', screen.open)); await m.settle(); }
  const reads = () => m.net.sent.filter((s) => s.path.startsWith(screen.url)).length;
  return { ...m, reads };
}

/** The one alert shows the wording of this mode, and the other one only after it is asked for. */
async function bothReachable(box: Node_, mode: Mode) {
  const [first, other, show] = mode === 'simple' ? [PLAIN, TECH, 'Show technical detail'] : [TECH, PLAIN, 'Show plain wording'];
  assert.equal(alerts(box).length, 1);
  const alert = alerts(box)[0]!;
  assert.ok(alert.textContent.includes(first), 'the wording of this mode');
  assert.equal(alert.textContent.includes(other), false, 'the other one is not shown yet');
  await press(byText(alert, 'button', show));
  assert.ok(alert.textContent.includes(other), 'one press brings the other one');
}

async function retry(m: { box: Node_; settle: () => Promise<void>; reads: () => number; view: () => string }, drawn: string) {
  const before = m.reads();
  await press(byText(alerts(m.box)[0]!, 'button', 'Try again'));
  await m.settle();
  assert.equal(m.reads(), before + 1);
  assert.equal(alerts(m.box).length, 0, 'the alert goes');
  // A screen that crashed has no alert either, so look for what it draws.
  assert.ok(m.view().includes(drawn), `the screen draws "${drawn}"`);
}

for (const screen of [INSIGHTS, ASK, ...SECTIONS, MACHINES, LOOPS, MODELS]) {
  for (const mode of MODES) {
    test(`${screen.name}, ${mode} mode: a failed read offers both wordings, and "Try again" reads again`, async (t) => {
      let down = true;
      const m = await draw(t, screen, mode, () => down);
      await bothReachable(m.box, mode);
      down = false;
      await retry(m, screen.drawn);
    });
  }
}

for (const screen of SECTIONS) {
  for (const mode of MODES) {
    test(`${screen.name}, ${mode} mode: when only the newest read failed, the data stays and both wordings are offered`, async (t) => {
      let down = false;
      const m = await draw(t, screen, mode, () => down);
      assert.equal(alerts(m.box).length, 0);
      assert.ok(m.view().includes(screen.drawn));
      const drawn = m.view();
      down = true;
      await act(async () => { markStale(); });
      await m.settle();
      assert.ok(m.view().includes(drawn), 'the kept data stays');
      await bothReachable(m.box, mode);
      down = false;
      await retry(m, screen.drawn);
      assert.equal(m.view(), drawn);
    });
  }
}
