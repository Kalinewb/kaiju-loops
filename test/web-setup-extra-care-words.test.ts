// The files that need extra care on Add a project (web/src/screens/setup/ReadProject.tsx), with stubbed answers: Simple
// mode says how many there are and keeps their paths one press away, Advanced lists them.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { byText, createElement, dialogs, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { ReadProject } = await import('../web/src/screens/setup/ReadProject.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const PATHS = ['server/auth.ts', 'deploy/**', 'server/migrations/'];
const HEADING = 'These need extra care:';

async function page(t: TestContext, o: { mode?: 'simple' | 'advanced'; paths?: string[] } = {}) {
  const found = { tools: 'TypeScript.', how_to_test: 'A script.', release: 'By hand.', activity: 'Daily.', checks: [{ cmd: 'npm test', expect: 'exit0' }], stage: 'development', sensitive_areas: o.paths ?? PATHS };
  let show: () => void = () => {};
  function Later() {
    const [on, set] = useState(false); show = () => set(true);
    return on ? createElement(ReadProject, { draftId: 'p2', stage: 'development', onChange: async () => true }) : null;
  }
  const m = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects/p2/read', () => ({ state: 'done', found, failure: null, cost_usd: 0 }));
  m.net.on('GET /api/projects/p2/checks', () => ({ static: [], full: [], timeout_s: 600 }));
  m.net.on('GET /api/projects/p2/areas', () => ({ areas: [] }));
  const mode = async (next: 'simple' | 'advanced') => {
    await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: next, setup: 'all' }));
    await m.settle();
  };
  await mode(o.mode ?? 'simple');
  await act(async () => show());
  await m.settle();
  return Object.assign(m, { mode });
}

const items = (m: { box: Node_ }) => (m.box.all() as Node_[]).filter((n) => n.nodeName === 'LI' && PATHS.includes(n.textContent)).map((n) => n.textContent);
const shownPaths = (m: { box: Node_ }) => PATHS.filter((p) => m.box.textContent.includes(p));
/** What every mode shows under the sentence or the list. */
function sameBelow(m: { box: Node_ }) {
  assert.ok(byText(m.box, 'button', 'Use these areas'));
  assert.ok(m.box.textContent.includes('You can change them under "Sensitive areas" on the Checks and approvals page.'));
  assert.equal(dialogs(m.box).length, 0);
}

for (const [count, words] of [[1, '1 file or folder'], [3, '3 files or folders']] as const) {
  test(`simple: ${words} are counted and no path is shown until asked for`, async (t) => {
    const paths = PATHS.slice(0, count);
    const m = await page(t, { paths });
    assert.ok(m.box.textContent.includes(`${HEADING} ${words}`));
    assert.deepEqual(shownPaths(m), []);
    assert.deepEqual(items(m), []);
    sameBelow(m);
    await press(byText(m.box, 'button', 'Show technical detail'));
    assert.ok(m.box.textContent.includes(`${HEADING} ${paths.join(', ')}`));
  });
}

test('advanced: every path is listed at once', async (t) => {
  const m = await page(t, { mode: 'advanced' });
  assert.ok(byText(m.box, 'p', HEADING));
  assert.deepEqual(items(m), PATHS);
  assert.ok(!byText(m.box, 'button', 'Show technical detail'));
  sameBelow(m);
});

test('changing the mode while the page is open changes what is shown', async (t) => {
  const m = await page(t);
  assert.deepEqual(shownPaths(m), []);
  await m.mode('advanced');
  assert.deepEqual(items(m), PATHS);
  assert.ok(!m.box.textContent.includes('files or folders'));
  await m.mode('simple');
  assert.ok(m.box.textContent.includes(`${HEADING} 3 files or folders`));
  assert.deepEqual(shownPaths(m), []);
});

for (const mode of ['simple', 'advanced'] as const) {
  test(`${mode}: with no such files neither the sentence nor a list is drawn`, async (t) => {
    const m = await page(t, { mode, paths: [] });
    assert.ok(byText(m.box, 'h3', 'What I suggest'));
    assert.ok(!m.box.textContent.includes('need extra care'));
    assert.ok(!byText(m.box, 'button', 'Use these areas'));
    assert.ok(!byText(m.box, 'button', 'Show technical detail'));
    // The only lists left are the lines about the project and, in Advanced, the test commands.
    assert.equal((m.box.all() as Node_[]).filter((n) => n.nodeName === 'UL' && !n.textContent.includes('Language and tools') && n.textContent !== 'npm test').length, 0);
  });
}
