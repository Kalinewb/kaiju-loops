// A step of Add a project that failed may have been paid for, and "Try again" pays again, so each of the five parts says
// what it cost. A step that used nothing, waits or runs says nothing of cost. Stubbed answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, mount } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype' };
const LOOK = { name: 'Paper', line: 'Calm, like a cookbook.', css: 'h1 { margin: 0 }', html: '<main><h1>Paper recipes</h1></main>' };
const FAILURE = { code: 'step_lost', tech: 'job lost: lease ran out', plain: 'The computer stopped answering.' };

/** The five parts: heading id, the address of its answer, the words before the figure, and the states before an end. */
const PARTS = [
  { id: 'start-talk', path: 'start-talk', before: 'Nothing else was started. ', busy: ['waiting', 'thinking'] },
  { id: 'read-project', path: 'read', before: '', busy: ['waiting', 'reading'] },
  { id: 'choose-look', path: 'looks', before: 'Nothing else was started. ', busy: ['waiting', 'drawing'] },
  { id: 'try-mock', path: 'mock', before: 'Nothing else was started. ', busy: ['waiting', 'making'] },
  { id: 'check-promises', path: 'promises', before: 'Nothing else was started. ', busy: ['waiting', 'writing'] },
] as const;
type Part = (typeof PARTS)[number];

/** The page with one part in `state` at this cost. The parts it stands on are finished. */
async function page(t: TestContext, mode: 'simple' | 'advanced', of: Part, state: string, cost: { cost_usd: number; cost_partial?: true }) {
  const rest = { failure: null, cost_usd: 0 };
  const answers: Record<string, Record<string, unknown>> = {
    'start-talk': { state: 'summary', idea: 'Recipes', answered: [], questions: [], summary: SUMMARY, ...rest },
    read: { state: 'none', found: null, ...rest },
    looks: { can_draw: true, state: 'done', looks: [LOOK], chosen: 0, ...rest },
    mock: { can_make: true, state: 'none', page: null, screens: [], added: [], ...rest },
    promises: { can_make: true, undecided: 0, state: 'none', lines: [], outdated: false, ...rest },
  };
  Object.assign(answers[of.path]!, { state, failure: state === 'failed' ? FAILURE : null, ...cost });
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  const projects = [{ id: 'p2', name: 'Recipes', setup_state: 'setting_up', values: { name: 'Recipes', repo_url: '/srv/recipes', stage: 'prototype' } }];
  m.net.on('GET /api/projects', () => ({ projects, choices: { machines: [] } }));
  m.net.on('GET /api/projects/p2/checks', () => ({ static: [], full: [], timeout_s: 600 }));
  for (const [path, answer] of Object.entries(answers)) m.net.on(`GET /api/projects/p2/${path}`, () => answer);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'all' }); show(true); });
  await m.settle();
  const found: Node_ | undefined = find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === of.id);
  assert.ok(found, of.id);
  return found;
}

const count = (text: string, words: string) => text.split(words).length - 1;
const costs = (text: string) => text.match(/cost/gi)?.length ?? 0;
const statuses = (n: Node_) => (n.all() as Node_[]).filter((c) => c.attributes.role === 'status');
const NO_COST = /cost|Nothing else was started/i;

for (const mode of ['simple', 'advanced'] as const) {
  for (const part of PARTS) {
    for (const [name, cost, words] of [
      ['a failed step that was paid for says the sum', { cost_usd: 0.04 }, 'Cost: $0.04.'],
      ['a failed step with work without a price says so', { cost_usd: 0.04, cost_partial: true }, 'Cost: $0.04, and some of the work reported no cost.'],
      ['a failed step with no price at all says none was reported', { cost_usd: 0, cost_partial: true }, 'No cost was reported.'],
    ] as const) {
      test(`${mode} ${part.id}: ${name}`, async (t) => {
        const section = await page(t, mode, part, 'failed', cost);
        const text = section.textContent;
        const line = `${part.before}${words}`;
        assert.equal(count(text, line), 1, text);
        assert.equal(costs(text), costs(words), 'cost is said once');
        assert.ok(byText(section, 'button', 'Try again'), text);
        const reason = text.indexOf(mode === 'simple' ? FAILURE.plain : FAILURE.tech);
        assert.ok(reason >= 0 && reason < text.indexOf('Try again') && text.indexOf('Try again') < text.indexOf(line), text);
        assert.ok(statuses(section).length > 0);
        for (const status of statuses(section)) assert.doesNotMatch(status.textContent, NO_COST);
      });
    }

    test(`${mode} ${part.id}: a failed step that used nothing says nothing of cost`, async (t) => {
      const section = await page(t, mode, part, 'failed', { cost_usd: 0 });
      assert.ok(byText(section, 'button', 'Try again'));
      assert.doesNotMatch(section.textContent, NO_COST);
    });

    for (const state of part.busy) {
      test(`${mode} ${part.id}: no cost while ${state}`, async (t) => {
        const section = await page(t, mode, part, state, { cost_usd: 0.04, cost_partial: true });
        assert.ok(statuses(section).length > 0 || state === 'waiting', section.textContent);
        assert.doesNotMatch(section.textContent, NO_COST);
      });
    }
  }
}
