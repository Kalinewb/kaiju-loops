// Loops, "Add a machine", when Copy cannot reach the clipboard: the page says what went wrong and what to do instead
// ("Could not copy. Select the line and copy it yourself."), never "Copied.", the line stays in its field to select,
// the page does not crash, and a second press with a working clipboard copies. (lawsofux.com: say what went wrong and
// how to recover.)
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { LoopEntry } from '../shared/loops.ts';
import type { MachineEntry } from '../shared/machines.ts';

const { MachinesScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { clearToasts } = await import('../web/src/lib/toast.ts');

const w = (code: string, tech: string, plain: string) => ({ code, tech, plain });
const loop = (): LoopEntry => ({ project_id: 'p1', name: 'Notch', stage: 'development', setup_state: 'ready', state: 'running', engineers_max: 2, machine: 'Laptop', reason: w('loop_running', 'running', 'Running: 2 engineers are at work.') });
const COMMAND = 'curl -fsSL http://vibmngr/install-runner.sh | bash -s -- --join abc123';
const NOTE = 'Run this on the computer you want to add. It works once, for 10 minutes.';
const FAILED = 'Could not copy. Select the line and copy it yourself.';
const LABEL = 'The line to run on the new computer';

// The same small helper as test/web-loops-machines.test.ts (copied, so that file stays as it is).
async function screen(t: TestContext, o: { machines: MachineEntry[]; loops?: LoopEntry[]; join?: () => Response | object }) {
  const router = createMemoryRouter([{ path: '/loops/machines', element: createElement(MachinesScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  m.net.on('GET /api/loops', () => ({ loops: o.loops ?? [loop()] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('GET /api/machines', () => ({ machines: o.machines }));
  m.net.on('POST /api/machines/join-code', o.join ?? (() => json(201, { code: 'abc123', expiresAt: Date.now() + 600_000, command: COMMAND, note: NOTE })));
  await act(async () => { await router.navigate('/loops/machines'); });
  await m.settle();
  return m;
}

// The screen is mounted before navigator is replaced: the first mount loads react-dom, which reads the real navigator.
/** Puts `value` in place of the browser's navigator for one test, and the real one back afterwards. Messages left on the screen are dropped too. */
function withNavigator(t: TestContext, value: unknown) {
  const was = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const set = (v: unknown) => Object.defineProperty(globalThis, 'navigator', { configurable: true, writable: true, value: v });
  set(value);
  t.after(() => { clearToasts(); if (was) Object.defineProperty(globalThis, 'navigator', was); else delete (globalThis as any).navigator; });
  return set;
}
const field = (m: { box: unknown }) => find(m.box as Node_, (n) => n.nodeName === 'INPUT' && n.attributes['aria-label'] === LABEL);
const held = (n: Node_ | undefined) => (n as any)?.value ?? n?.attributes.value;
const count = (view: string, words: string) => view.split(words).length - 1;

async function opened(t: TestContext) {
  const m = await screen(t, { machines: [] });
  await press(byText(m.box as Node_, 'button', 'Add a machine')); await m.settle();
  assert.equal(held(field(m)), COMMAND, 'the line is in its labelled field before Copy');
  return m;
}

test('when the clipboard refuses, Copy says so, never says Copied, and the line stays in its field', async (t) => {
  const asked: string[] = [];
  const m = await opened(t);
  withNavigator(t, { clipboard: { writeText: async (s: string) => { asked.push(s); throw new Error('NotAllowedError: Write permission denied.'); } } });
  await press(byText(m.box as Node_, 'button', 'Copy')); await m.settle();
  assert.deepEqual(asked, [COMMAND], 'Copy tried the clipboard once, with the exact line');
  const v = m.view();
  assert.equal(count(v, FAILED), 1, 'the failure is said once');
  assert.equal(v.includes('Copied.'), false);
  assert.equal(v.includes('NotAllowedError'), false, 'the browser\'s own error text is not shown');
  assert.equal(held(field(m)), COMMAND, 'the line is still there to select');
  assert.ok(byText(m.box as Node_, 'button', 'Copy'), 'Copy is still offered');
});

test('when the browser has no clipboard at all, Copy says the same and the page stays up', async (t) => {
  const m = await opened(t);
  withNavigator(t, {});
  await press(byText(m.box as Node_, 'button', 'Copy')); await m.settle();
  const v = m.view();
  assert.equal(count(v, FAILED), 1);
  assert.equal(v.includes('Copied.'), false);
  assert.match(v, /Where the loops run\./, 'the page did not crash');
  assert.match(v, /It works once, for 10 minutes\./);
  assert.equal(held(field(m)), COMMAND);
  assert.ok(byText(m.box as Node_, 'button', 'Add a machine'));
  assert.ok(byText(m.box as Node_, 'button', 'Copy'));
});

test('after a failed Copy, a second press with a working clipboard writes the line and says Copied', async (t) => {
  const written: string[] = [];
  const m = await opened(t);
  const set = withNavigator(t, { clipboard: { writeText: async () => { throw new Error('refused'); } } });
  await press(byText(m.box as Node_, 'button', 'Copy')); await m.settle();
  assert.equal(count(m.view(), FAILED), 1);
  assert.equal(m.view().includes('Copied.'), false);
  assert.equal(written.length, 0);

  set({ clipboard: { writeText: async (s: string) => { written.push(s); } } });
  await press(byText(m.box as Node_, 'button', 'Copy')); await m.settle();
  assert.deepEqual(written, [COMMAND]);
  assert.match(m.view(), /Copied\./);
  assert.equal(count(m.view(), FAILED), 1, 'the second press adds no second failure message');
  assert.equal(held(field(m)), COMMAND);
});
