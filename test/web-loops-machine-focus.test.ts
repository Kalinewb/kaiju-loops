// Loops, "Where the loops run.": the keyboard keeps its place in the Change form. Opening goes to the name, Cancel and a
// successful Save go back to that machine's Change button, and a refused Save goes to the refusal line.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { MachineEntry } from '../shared/machines.ts';

const { MachinesScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const w = (code: string, tech: string, plain: string) => ({ code, tech, plain });
const machine = (o: Partial<MachineEntry> = {}): MachineEntry => ({ id: 'm1', name: 'Server', state: 'ready', status: w('machine_ready', 'ready', 'Ready for work.'), detail: null, runs: [], lastSeenAt: 1, engineerSlots: 2, testSlots: 1, ...o });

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
const changeButton = (m: M) => find(root(m), (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === 'Change Server')!;
const nameField = (m: M) => find(root(m), (n) => n.nodeName === 'INPUT' && n.attributes.id === 'machine-name-m1')!;
const tasksField = (m: M) => find(root(m), (n) => n.nodeName === 'INPUT' && n.attributes.id === 'machine-tasks-m1')!;
const open = async (m: M) => { await press(changeButton(m)); await m.settle(); };
const click = async (m: M, label: string) => { await press(byText(root(m), 'button', label)); await m.settle(); };

test('opening the form puts the keyboard in the name field', async (t) => {
  const m = await screen(t);
  await open(m);
  assert.ok(active() === nameField(m), 'the name field has the keyboard');
});

test('Cancel puts the keyboard back on that machine\'s Change button', async (t) => {
  const m = await screen(t);
  await open(m);
  await click(m, 'Cancel');
  assert.ok(active() === changeButton(m), 'Change has the keyboard again');
});

test('a successful Save puts the keyboard back on Change', async (t) => {
  const m = await screen(t);
  m.net.on('PATCH /api/machines/m1', () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'x-change-id': 'c1' } }));
  await open(m);
  await act(async () => { props(tasksField(m)).onChange({ target: { value: '3' }, currentTarget: { value: '3' } }); });
  await click(m, 'Save');
  assert.equal(m.net.sent.filter((s) => s.method === 'PATCH').length, 1);
  assert.equal(find(root(m), (n) => n.nodeName === 'INPUT' && n.attributes.id === 'machine-name-m1'), undefined);
  assert.ok(active() === changeButton(m), 'Change has the keyboard again');
});

test('a refused Save (a number out of range) puts the keyboard on the refusal line', async (t) => {
  const m = await screen(t);
  await open(m);
  await act(async () => { props(tasksField(m)).onChange({ target: { value: '99' }, currentTarget: { value: '99' } }); });
  await click(m, 'Save');
  const alert = find(root(m), (n) => n.attributes.role === 'alert' && n.textContent.includes('whole number'));
  assert.ok(alert, 'a refusal is shown');
  assert.equal(m.net.sent.filter((s) => s.method === 'PATCH').length, 0);
  assert.ok(active() === alert, 'the refusal line has the keyboard');
});

test('a refusal from the server also takes the keyboard', async (t) => {
  const m = await screen(t);
  m.net.on('PATCH /api/machines/m1', () => json(400, { error: 'That name is taken. Nothing was changed.' }));
  await open(m);
  await act(async () => { props(nameField(m)).onChange({ target: { value: 'Studio' }, currentTarget: { value: 'Studio' } }); });
  await click(m, 'Save');
  const alert = find(root(m), (n) => n.attributes.role === 'alert' && n.textContent.includes('taken'));
  assert.ok(alert);
  assert.ok(active() === alert, 'the refusal line has the keyboard');
});
