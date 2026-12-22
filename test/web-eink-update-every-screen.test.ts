// V-328: in E-ink every screen that uses Page says when it was updated and offers "Update now", exactly once.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryRouter } from 'react-router-dom';
import { byText, createElement, eventSources, mount, press } from './helpers/web-harness.ts';
import type { Mounted } from './helpers/web-harness.ts';
import type { TestContext } from 'node:test';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { closeStream } = await import('../web/src/lib/stream.ts');
const { resetAppearance } = await import('../web/src/lib/appearance.ts');

const open = (t: TestContext, path: string, appearance: string) =>
  mount(t, () => createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: [path] }), children: createElement(App) }), { saved: { 'vibmngr-appearance': appearance } });
const buttons = (m: Mounted) => m.box.all().filter((n: any) => n.nodeName === 'BUTTON' && n.textContent.trim() === 'Update now').length;

test.afterEach(() => { closeStream(); resetAppearance(); });

test('E-ink: Plan, Insights and Loops each show the updated line and exactly one "Update now"', async (t) => {
  for (const path of ['/plan', '/insights', '/loops']) {
    const m = await open(t, path, 'eink');
    assert.match(m.view(), /Updated \d\d:\d\d · Update now/, path);
    assert.equal(buttons(m), 1, path);
  }
});

test('E-ink: Now shows exactly one, before the board', async (t) => {
  const m = await open(t, '/now', 'eink');
  assert.equal(buttons(m), 1);
  const v = m.view();
  assert.ok(v.indexOf('Update now') >= 0 && v.indexOf('Update now') < v.indexOf('Add a project'), 'before what the screen shows');
});

test('Dark: none of the four shows it', async (t) => {
  for (const path of ['/now', '/plan', '/insights', '/loops']) {
    const m = await open(t, path, 'dark');
    assert.equal(buttons(m), 0, path);
    assert.doesNotMatch(m.view(), /Update now/, path);
  }
});

test('E-ink: "Update now" on Plan asks the server for the plan again, with no event source', async (t) => {
  const m = await open(t, '/plan', 'eink');
  const reads = () => m.net.sent.filter((s) => s.method === 'GET' && s.path === '/api/plan').length;
  const before = reads();
  assert.ok(before >= 1);
  await press(byText(m.box, 'button', 'Update now'));
  await m.settle();
  assert.equal(reads(), before + 1);
  assert.equal(eventSources.length, 0);
});
