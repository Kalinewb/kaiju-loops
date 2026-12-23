// The cost each part of Add a project says, when some of the work reported no price and when all of it did. Stubbed answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, find, mount } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype' };
const LOOK = { name: 'Paper', line: 'Calm, like a cookbook.', css: 'h1 { margin: 0 }', html: '<main><h1>Paper recipes</h1></main>' };
const FOUND = { stage: 'maintained', tools: 'Node.', how_to_test: 'Run the tests.', release: 'By hand.', activity: 'Busy.', checks: [{ cmd: 'npm test', expect: 'exit0' }], sensitive_areas: [] };

/** The five parts by their heading ids, and the cost words each one puts before the figure. */
const PARTS = [
  ['start-talk', 'Nothing else was started. '], ['read-project', ''], ['choose-look', 'Nothing else was started. '],
  ['try-mock', 'Nothing else was started. '], ['check-promises', 'Nothing else was started. '],
] as const;
const COVERS = 'This covers every drawing so far.';

async function page(t: TestContext, mode: 'simple' | 'advanced', cost: { cost_usd: number; cost_partial?: true }) {
  const rest = { failure: null, ...cost };
  const answers = {
    'start-talk': { state: 'summary', idea: 'Recipes', answered: [], questions: [], summary: SUMMARY, ...rest },
    read: { state: 'done', found: FOUND, ...rest },
    looks: { can_draw: true, state: 'done', looks: [LOOK], chosen: 0, ...rest },
    mock: { can_make: true, state: 'done', page: '<main><h1>Recipes</h1></main>', screens: [{ id: 'list', title: 'Recipes' }], added: [], ...rest },
    promises: { can_make: true, undecided: 0, state: 'done', lines: [{ id: 'a', kind: 'promise', text: 'You can add a recipe.', by: 'ai' }], outdated: false, ...rest },
  };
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
  return m;
}

const part = (m: Mounted, id: string): string => {
  const found: Node_ | undefined = find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === id);
  assert.ok(found, id);
  return found.textContent;
};

for (const mode of ['simple', 'advanced'] as const) {
  for (const [name, cost, words, covers] of [
    ['with the flag each part says some work reported no cost', { cost_usd: 0.04, cost_partial: true }, 'Cost: $0.04, and some of the work reported no cost.', false],
    ["without the flag the words are today's", { cost_usd: 0.04 }, 'Cost: $0.04.', true],
    ['with the flag and no sum it says no cost was reported', { cost_usd: 0, cost_partial: true }, 'No cost was reported.', false],
  ] as const) {
    test(`${mode}: ${name}`, async (t) => {
      const m = await page(t, mode, cost);
      for (const [id, before] of PARTS) {
        const text = part(m, id);
        assert.ok(text.includes(`${before}${words}`), `${id}: ${text}`);
        if (cost.cost_usd === 0) assert.ok(!text.includes('some of the work'), id);
      }
      assert.equal(part(m, 'choose-look').includes(COVERS), covers);
    });
  }
}
