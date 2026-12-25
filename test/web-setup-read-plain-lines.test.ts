// "Reading the project" and "What I suggest" in Simple mode: no command or file name the AI wrote is on the page until it
// is asked for, plain lines are shown as they are, and Advanced mode shows everything as given.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, mount, press } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { isPlainSentence, readPlain } from '../shared/plain-sentence.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const PLAIN_LINE = 'This was only described in technical words.';
const TECH = {
  how_to_test: 'npm run test:unit, see vitest.config.ts',
  release: 'Run scripts/deploy.sh on the main branch.',
  activity: 'See CHANGELOG.md for the latest work.',
  stage_why: 'package.json is at version 3.',
};
const PLAIN = {
  how_to_test: 'The whole suite runs in one go.', release: 'A script publishes it.', activity: 'Commits every day.',
  stage_why: 'People already use it.',
};
const TOOLS = 'TypeScript, npm run build, vite.config.ts';
const CHECKS = [{ cmd: 'npm test', expect: 'exit0' }, { cmd: 'npm run lint', expect: 'contains:clean' }];
const FOUND = { tools: TOOLS, ...PLAIN, checks: CHECKS, stage: 'maintained', sensitive_areas: [], install: 'npm ci' };
const KEYS = [['how_to_test', 'How to test it'], ['release', 'How it is released'], ['activity', 'How active it is']] as const;

async function page(t: TestContext, found: Record<string, unknown>, mode: 'simple' | 'advanced' = 'simple') {
  const projects = [{ id: 'p2', name: '', setup_state: 'setting_up', values: { stage: 'development', repo_url: '/srv/recipes' } }];
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  const checks = { static: [], full: [], timeout_s: 600 };
  m.net.on('GET /api/projects', () => ({ projects, choices: { machines: [] } }));
  m.net.on('GET /api/projects/p2/start-talk', () => ({ state: 'none', idea: '', answered: [], questions: [], summary: null, failure: null, cost_usd: 0 }));
  m.net.on('GET /api/projects/p2/read', () => ({ state: 'done', found, failure: null, cost_usd: 0 }));
  m.net.on('GET /api/projects/p2/checks', () => checks);
  m.net.on('PATCH /api/projects/p2/checks', () => checks);
  m.net.on('PATCH /api/projects/p2', () => ({ values: {} }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'all' }); show(true); });
  await m.settle();
  return m;
}

const section = (m: Mounted) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === 'read-project')!;
const said = (m: Mounted) => section(m).textContent;
const buttons = (m: Mounted) => (section(m).all() as Node_[]).filter((n) => n.nodeName === 'BUTTON');
const toggles = (m: Mounted) => buttons(m).filter((n) => /^(Show|Hide) (technical detail|plain wording)$/.test(n.textContent));
const named = (m: Mounted, about: string) => toggles(m).find((n) => n.attributes['aria-label'] === `Show technical detail: ${about}`)!;

test('Simple mode keeps commands and file names out until they are asked for', async (t) => {
  const m = await page(t, { ...FOUND, ...TECH });
  for (const line of Object.values(TECH)) assert.equal(said(m).includes(line), false, line);
  for (const [, name] of KEYS) assert.ok(said(m).includes(`${name}: ${PLAIN_LINE}`), name);
  assert.ok(said(m).includes('Stage: Maintained'));
  for (const [key, name] of KEYS) {
    await press(named(m, name));
    assert.ok(said(m).includes(TECH[key]), TECH[key]);
  }
  assert.equal(said(m).includes(TECH.stage_why), false);
  await press(named(m, 'Stage'));
  assert.ok(said(m).includes(`Stage: Maintained. ${TECH.stage_why}`));
});

test('plain lines are shown as they are, with no extra button', async (t) => {
  const m = await page(t, FOUND);
  for (const [key, name] of KEYS) assert.ok(said(m).includes(`${name}: ${PLAIN[key]}`), name);
  assert.ok(said(m).includes(`Stage: Maintained. ${PLAIN.stage_why}`));
  assert.equal(said(m).includes(PLAIN_LINE), false);
  assert.equal(toggles(m).length, 1, 'only the install line has one');
});

test('Advanced mode shows the lines as given, the count of commands and the list', async (t) => {
  const m = await page(t, { ...FOUND, ...TECH }, 'advanced');
  for (const [key, name] of KEYS) assert.ok(said(m).includes(`${name}: ${TECH[key]}`), name);
  assert.ok(said(m).includes(`Stage: Maintained. ${TECH.stage_why}`));
  assert.ok(said(m).includes('How it is tested: 2 commands'));
  for (const { cmd } of CHECKS) assert.ok(said(m).includes(cmd), cmd);
  assert.equal(toggles(m).length, 1, 'only the install line has one');
});

for (const [count, words] of [[1, '1 check'], [2, '2 checks']] as const) {
  test(`Simple mode says ${words} and never the word command`, async (t) => {
    const m = await page(t, { ...FOUND, tools: 'TypeScript', checks: CHECKS.slice(0, count) });
    assert.ok(said(m).includes(`How it is tested: ${words}`));
    assert.doesNotMatch(said(m), /commands?/i);
  });
}

for (const mode of ['simple', 'advanced'] as const) {
  test(`${mode}: Language and tools is shown as given`, async (t) => {
    const m = await page(t, FOUND, mode);
    assert.ok(said(m).includes(`Language and tools: ${TOOLS}`));
  });
}

test('Use this stage and Install them this way send their changes', async (t) => {
  const m = await page(t, { ...FOUND, ...TECH });
  await press(byText(section(m), 'button', 'Use this stage'));
  await m.settle();
  await press(byText(section(m), 'button', 'Install them this way'));
  await m.settle();
  assert.deepEqual(m.net.sent.filter((s) => s.method === 'PATCH').map((s) => [s.path, s.body]), [
    ['/api/projects/p2', { stage: 'maintained' }],
    ['/api/projects/p2/checks', { install: 'npm ci' }],
  ]);
});

test('readPlain and isPlainSentence judge alike', () => {
  const plain = [...Object.values(PLAIN), 'A deploy script.'];
  const technical = [...Object.values(TECH), 'Run `make`.', 'Fails with exit code 1.', 'Use --force.', '', ' padded ', 'x'.repeat(301)];
  for (const [texts, good] of [[plain, true], [technical, false]] as const) {
    for (const text of texts) {
      assert.equal(isPlainSentence(text), good, text);
      assert.equal(readPlain({ plain: text }) !== null, good, text);
    }
  }
});
