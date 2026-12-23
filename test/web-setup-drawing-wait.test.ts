// The two long waits of Add a project: while a computer draws the example screens or makes the mock, the page says what it
// does and how long it can take, outside the status line. The cost under the screens is named as the total of all drawings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, find, mount } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { LOOKS_MAX_SECONDS as LOOKS_JOB_SECONDS } from '../server/engine/looks-job.ts';
import { MOCK_MAX_SECONDS as MOCK_JOB_SECONDS } from '../server/engine/mock-job.ts';
import { LOOKS_MAX_SECONDS } from '../shared/looks.ts';
import type { Looks } from '../shared/looks.ts';
import { MOCK_MAX_SECONDS } from '../shared/mock.ts';
import type { MockState } from '../shared/mock.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype' };
const TALK = { state: 'summary', idea: 'Recipes', answered: [], questions: [], summary: SUMMARY, failure: null, cost_usd: 0 };
const LOOK = { name: 'Paper', line: 'Calm, like a cookbook.', css: 'h1 { margin: 0 }', html: '<main><h1>Paper recipes</h1></main>' };
const WHY = { code: 'looks_lost', tech: 'looks lost: the lease ran out', plain: 'The computer stopped answering. Try again.' } as const;

const looksOf = (over: Partial<Looks> = {}): Looks => ({ can_draw: true, state: 'none', looks: [], chosen: null, failure: null, cost_usd: 0, ...over });
const mockOf = (over: Partial<MockState> = {}): MockState => ({ can_make: true, state: 'none', page: null, screens: [], added: [], failure: null, cost_usd: 0, ...over });

const LOOKS_LINE = `A computer is drawing three screens from your summary. This takes at most ${LOOKS_MAX_SECONDS / 60} minutes. You can leave this page and come back.`;
const MOCK_LINE = `A computer is making screens you can click, in the look you chose. This takes at most ${MOCK_MAX_SECONDS / 60} minutes. You can leave this page and come back.`;
const TOTAL = 'This covers every drawing so far.';

/** The page against a stub that holds one draft, its example screens and its mock. */
async function page(t: TestContext, mode: 'simple' | 'advanced', looks: Looks, mock: MockState) {
  const projects = [{ id: 'p2', name: 'Recipes', setup_state: 'setting_up', values: { name: 'Recipes' } }];
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects, choices: { machines: [] } }));
  m.net.on('GET /api/projects/p2/start-talk', () => TALK);
  m.net.on('GET /api/projects/p2/looks', () => looks);
  m.net.on('GET /api/projects/p2/mock', () => mock);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'all' }); show(true); });
  await m.settle();
  return m;
}

const all = (n: Node_) => n.all() as Node_[];
const section = (m: Mounted, id: string) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === id)!;
const paragraphs = (n: Node_) => all(n).filter((c) => c.nodeName === 'P').map((c) => c.textContent);
const statuses = (n: Node_) => all(n).filter((c) => c.attributes.role === 'status').map((c) => c.textContent);

test('the server gives its jobs the seconds that the page names', () => {
  assert.deepEqual([LOOKS_MAX_SECONDS, MOCK_MAX_SECONDS], [300, 600]);
  assert.deepEqual([LOOKS_JOB_SECONDS, MOCK_JOB_SECONDS], [LOOKS_MAX_SECONDS, MOCK_MAX_SECONDS]);
});

for (const mode of ['simple', 'advanced'] as const) {
  for (const state of ['none', 'waiting', 'drawing', 'done', 'failed'] as const) {
    test(`${mode}: example screens, ${state}: the line about the computer is there only while drawing`, async (t) => {
      const looks = looksOf({ state, looks: state === 'done' ? [LOOK] : [], failure: state === 'failed' ? WHY : null });
      const m = await page(t, mode, looks, mockOf({ can_make: false }));
      const s = section(m, 'choose-look');
      assert.equal(paragraphs(s).includes(LOOKS_LINE), state === 'drawing');
      assert.equal(s.textContent.includes('A computer is drawing'), state === 'drawing');
      if (state === 'drawing') assert.deepEqual(statuses(s), ['Drawing the examples']);
    });
  }

  for (const state of ['none', 'waiting', 'making', 'done', 'failed'] as const) {
    test(`${mode}: mock, ${state}: the line about the computer is there only while making`, async (t) => {
      const mock = mockOf({ state, page: state === 'done' ? '<p>x</p>' : null, failure: state === 'failed' ? WHY : null });
      const m = await page(t, mode, looksOf({ state: 'done', looks: [LOOK], chosen: 0 }), mock);
      const s = section(m, 'try-mock');
      assert.equal(paragraphs(s).includes(MOCK_LINE), state === 'making');
      assert.equal(s.textContent.includes('A computer is making'), state === 'making');
      if (state === 'making') assert.deepEqual(statuses(s), ['Making the mock']);
    });
  }

  for (const state of ['done', 'failed'] as const) {
    test(`${mode}: ${state} screens that cost something name the total right after the cost`, async (t) => {
      const looks = looksOf({ state, looks: state === 'done' ? [LOOK] : [], failure: state === 'failed' ? WHY : null, cost_usd: 0.04 });
      const said = paragraphs(section(await page(t, mode, looks, mockOf({ can_make: false })), 'choose-look'));
      const cost = said.indexOf('Nothing else was started. Cost: $0.04.');
      assert.ok(cost >= 0, said.join('\n'));
      assert.equal(said[cost + 1], TOTAL);
    });

    test(`${mode}: ${state} screens with no cost name no total`, async (t) => {
      const looks = looksOf({ state, looks: state === 'done' ? [LOOK] : [], failure: state === 'failed' ? WHY : null });
      const s = section(await page(t, mode, looks, mockOf({ can_make: false })), 'choose-look');
      assert.ok(!s.textContent.includes(TOTAL));
    });
  }
}
