// Add a project: a cost that adds up every try says so right after it, in every part, and each long wait says what the
// computer does, how long it can take and that the page can be left. Stubbed answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, find, mount } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { PROMISES_MAX_SECONDS as PROMISES_JOB_SECONDS } from '../server/engine/promises-job.ts';
import { READ_MAX_SECONDS as READ_JOB_SECONDS } from '../server/engine/read-job.ts';
import { START_MAX_SECONDS as START_JOB_SECONDS } from '../server/engine/start-job.ts';
import { READ_MAX_SECONDS } from '../shared/project-read.ts';
import { PROMISES_MAX_SECONDS } from '../shared/promise-list.ts';
import { START_MAX_SECONDS } from '../shared/start-talk.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype' };
const LOOK = { name: 'Paper', line: 'Calm, like a cookbook.', css: 'h1 { margin: 0 }', html: '<main><h1>Paper recipes</h1></main>' };
const FOUND = { tools: 'Node', how_to_test: 'npm test', release: 'By hand', activity: 'Active', checks: [], stage: 'prototype', sensitive_areas: [] };
const FAILURE = { code: 'step_lost', tech: 'job lost: lease ran out', plain: 'The computer stopped answering.' };

const TOTAL = 'This covers every try so far.';
const DRAWINGS = 'This covers every drawing so far.';

/** The four parts that name a total: heading id, the address of its answer and the state that is its good end. */
const PARTS = [
  { id: 'start-talk', path: 'start-talk', done: 'summary' },
  { id: 'read-project', path: 'read', done: 'done' },
  { id: 'try-mock', path: 'mock', done: 'done' },
  { id: 'check-promises', path: 'promises', done: 'done' },
] as const;

/** The three waits: the states of the part, the one a computer works in, the status line and the paragraph. */
const WAITS = [
  { id: 'start-talk', path: 'start-talk', working: 'thinking', status: 'Thinking of questions',
    states: ['none', 'waiting', 'thinking', 'questions', 'summary', 'failed'],
    line: `A computer is thinking about what you wrote. This takes at most ${START_MAX_SECONDS / 60} minutes. You can leave this page and come back.` },
  { id: 'read-project', path: 'read', working: 'reading', status: 'Reading the code',
    states: ['none', 'waiting', 'reading', 'done', 'failed'],
    line: `A computer fetches the code, then reads it for at most ${READ_MAX_SECONDS / 60} minutes. You can leave this page and come back.` },
  { id: 'check-promises', path: 'promises', working: 'writing', status: 'Writing the promises',
    states: ['none', 'waiting', 'writing', 'done', 'failed'],
    line: `A computer is writing the list from your summary and the mock. This takes at most ${PROMISES_MAX_SECONDS / 60} minutes. You can leave this page and come back.` },
] as const;

/** What a part answers in `state`. */
function answer(path: string, state: string): Record<string, unknown> {
  const failure = state === 'failed' ? FAILURE : null;
  if (path === 'start-talk') return { state, failure, questions: state === 'questions' ? ['Who cooks?'] : [], summary: state === 'summary' ? SUMMARY : null };
  if (path === 'read') return { state, failure, found: state === 'done' ? FOUND : null };
  if (path === 'mock') return { state, failure, page: state === 'done' ? '<p>x</p>' : null };
  return { state, failure };
}

/** The page with one part's answer changed by `over`, and that part's section. The parts it stands on are finished. */
async function page(t: TestContext, mode: 'simple' | 'advanced', of: { id: string; path: string }, over: Record<string, unknown>) {
  const rest = { failure: null, cost_usd: 0 };
  const answers: Record<string, Record<string, unknown>> = {
    'start-talk': { state: 'summary', idea: 'Recipes', answered: [], questions: [], summary: SUMMARY, ...rest },
    read: { state: 'none', found: null, ...rest },
    looks: { can_draw: true, state: 'done', looks: [LOOK], chosen: 0, ...rest },
    mock: { can_make: true, state: 'none', page: null, screens: [], added: [], ...rest },
    promises: { can_make: true, undecided: 0, state: 'none', lines: [], outdated: false, ...rest },
  };
  Object.assign(answers[of.path]!, over);
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  const projects = [{ id: 'p2', name: 'Recipes', setup_state: 'setting_up', values: { name: 'Recipes', repo_url: '/srv/recipes', stage: 'prototype' } }];
  m.net.on('GET /api/projects', () => ({ projects, choices: { machines: [] } }));
  m.net.on('GET /api/projects/p2/checks', () => ({ static: [], full: [], timeout_s: 600 }));
  for (const [path, body] of Object.entries(answers)) m.net.on(`GET /api/projects/p2/${path}`, () => body);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'all' }); show(true); });
  await m.settle();
  const found: Node_ | undefined = find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === of.id);
  assert.ok(found, of.id);
  return found;
}

const all = (n: Node_) => n.all() as Node_[];
const paragraphs = (n: Node_) => all(n).filter((c) => c.nodeName === 'P').map((c) => c.textContent);
const statuses = (n: Node_) => all(n).filter((c) => c.attributes.role === 'status').map((c) => c.textContent);

test('the server gives its jobs the seconds that the page names', () => {
  assert.deepEqual([START_MAX_SECONDS, READ_MAX_SECONDS, PROMISES_MAX_SECONDS], [180, 300, 300]);
  assert.deepEqual([START_JOB_SECONDS, READ_JOB_SECONDS, PROMISES_JOB_SECONDS], [START_MAX_SECONDS, READ_MAX_SECONDS, PROMISES_MAX_SECONDS]);
});

for (const mode of ['simple', 'advanced'] as const) {
  for (const part of PARTS) {
    for (const state of [part.done, 'failed']) {
      test(`${mode} ${part.id}, ${state}: the sum is said to cover every try, right after the cost`, async (t) => {
        const said = paragraphs(await page(t, mode, part, { ...answer(part.path, state), cost_usd: 0.04 }));
        const cost = said.findIndex((p) => p.endsWith('Cost: $0.04.'));
        assert.ok(cost >= 0, said.join('\n'));
        assert.equal(said[cost + 1], TOTAL);
        assert.equal(said.filter((p) => p === TOTAL).length, 1);
      });

      for (const [name, cost] of [['a sum that leaves work out', { cost_usd: 0.04, cost_partial: true }], ['a sum of 0', { cost_usd: 0 }]] as const) {
        test(`${mode} ${part.id}, ${state}: ${name} is not said to cover every try`, async (t) => {
          const section = await page(t, mode, part, { ...answer(part.path, state), ...cost });
          assert.ok(!section.textContent.includes(TOTAL), section.textContent);
        });
      }
    }
  }

  for (const state of ['done', 'failed']) {
    test(`${mode} choose-look, ${state}: keeps its own sentence`, async (t) => {
      const over = { state, looks: state === 'done' ? [LOOK] : [], chosen: null, failure: state === 'failed' ? FAILURE : null, cost_usd: 0.04 };
      const section = await page(t, mode, { id: 'choose-look', path: 'looks' }, over);
      assert.ok(paragraphs(section).includes(DRAWINGS), section.textContent);
      assert.ok(!section.textContent.includes(TOTAL), section.textContent);
    });
  }

  for (const wait of WAITS) {
    for (const state of wait.states) {
      test(`${mode} ${wait.id}, ${state}: the line about the computer is there only while ${wait.working}`, async (t) => {
        const section = await page(t, mode, wait, answer(wait.path, state));
        const working = state === wait.working;
        assert.equal(paragraphs(section).includes(wait.line), working, section.textContent);
        assert.equal(section.textContent.includes('You can leave this page'), working, section.textContent);
        if (working) assert.deepEqual(statuses(section), [wait.status]);
      });
    }
  }
}
