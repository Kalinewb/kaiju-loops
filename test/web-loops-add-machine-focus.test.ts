// Loops, "Where the loops run.": the keyboard keeps its place in "Add a machine" and in a Save with nothing changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { MachineEntry } from '../shared/machines.ts';

const { MachinesScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const w = (code: string, tech: string, plain: string) => ({ code, tech, plain });
const machine = (): MachineEntry => ({ id: 'm1', name: 'Server', state: 'ready', status: w('machine_ready', 'ready', 'Ready for work.'), detail: null, runs: [], lastSeenAt: 1, engineerSlots: 2, testSlots: 1 });
const COMMAND = 'curl -s https://example.test/join | sh';

async function screen(t: TestContext) {
  const router = createMemoryRouter([{ path: '/loops/machines', element: createElement(MachinesScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  m.net.on('GET /api/loops', () => ({ loops: [] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('GET /api/machines', () => ({ machines: [machine()] }));
  await act(async () => { await router.navigate('/loops/machines'); });
  await m.settle();
  return m;
}
type M = Awaited<ReturnType<typeof screen>>;
const root = (m: M) => m.box as Node_;
const active = () => (globalThis as any).document.activeElement;
const commandInput = (m: M) => find(root(m), (n) => n.nodeName === 'INPUT' && n.attributes['aria-label'] === 'The line to run on the new computer');
const changeButton = (m: M) => find(root(m), (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === 'Change Server')!;
const click = async (m: M, label: string) => { await press(byText(root(m), 'button', label)); await m.settle(); };
const joinOk = () => json(201, { code: 'abc123', expiresAt: Date.now() + 600_000, command: COMMAND, note: 'Run this on the new computer.' });

test('a new code puts the keyboard on the command line, and a second press does it again', async (t) => {
  const m = await screen(t);
  m.net.on('POST /api/machines/join-code', joinOk);
  await click(m, 'Add a machine');
  const input = commandInput(m)!;
  assert.ok(input, 'the line is shown');
  assert.ok(active() === input, 'the line has the keyboard');
  (byText(root(m), 'button', 'Add a machine') as any).focus();
  assert.ok(active() !== input);
  await click(m, 'Add a machine');
  assert.ok(active() === commandInput(m), 'a fresh code takes the keyboard again');
});

test('a refused join-code request puts the keyboard on the refusal line', async (t) => {
  const m = await screen(t);
  m.net.on('POST /api/machines/join-code', () => json(429, { error: 'Too many codes just now. Try again in a minute.' }));
  await click(m, 'Add a machine');
  const alert = find(root(m), (n) => n.attributes.role === 'alert' && n.textContent.includes('Too many codes'));
  assert.ok(alert, 'a refusal is shown');
  assert.equal(alert.attributes.tabindex, '-1');
  assert.equal(commandInput(m), undefined);
  assert.ok(active() === alert, 'the refusal line has the keyboard');
});

test('a Save with nothing changed goes back to that machine\'s Change button', async (t) => {
  const m = await screen(t);
  await press(changeButton(m)); await m.settle();
  await click(m, 'Save');
  assert.equal(m.net.sent.filter((s) => s.method === 'PATCH').length, 0);
  assert.equal(find(root(m), (n) => n.nodeName === 'INPUT' && n.attributes.id === 'machine-name-m1'), undefined, 'the form is closed');
  assert.ok(active() === changeButton(m), 'Change has the keyboard again');
});
