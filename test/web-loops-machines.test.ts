// Loops, "Where the loops run.": the machines with state, size and projects; the empty state; "Add a machine" shows the
// note and the exact command on the page, Copy writes it; a refusal shows the server's words and no command.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, dialogs, find, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { LoopEntry } from '../shared/loops.ts';
import type { MachineEntry } from '../shared/machines.ts';

const { LoopsScreen, MachinesScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const w = (code: string, tech: string, plain: string) => ({ code, tech, plain });
const loop = (): LoopEntry => ({ project_id: 'p1', name: 'Notch', stage: 'development', setup_state: 'ready', state: 'running', engineers_max: 2, machine: 'Laptop', reason: w('loop_running', 'running', 'Running: 2 engineers are at work.') });
const machine = (o: Partial<MachineEntry>): MachineEntry => ({ id: 'm1', name: 'Server', state: 'ready', status: w('machine_ready', 'ready', 'Ready for work.'), detail: '8 cores, 16 GB', runs: ['Kaiju Planner', 'Notch'], lastSeenAt: 1, engineerSlots: 1, testSlots: 1, ...o });
const COMMAND = 'curl -fsSL http://vibmngr/install-runner.sh | bash -s -- --join abc123';
const NOTE = 'Run this on the computer you want to add. It works once, for 10 minutes.';

async function screen(t: TestContext, o: { machines: MachineEntry[]; loops?: LoopEntry[]; join?: () => Response | object }) {
  const router = createMemoryRouter([{ path: '/loops', element: createElement(LoopsScreen) }, { path: '/loops/machines', element: createElement(MachinesScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  m.net.on('GET /api/loops', () => ({ loops: o.loops ?? [loop()] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('GET /api/machines', () => ({ machines: o.machines }));
  m.net.on('POST /api/machines/join-code', o.join ?? (() => json(201, { code: 'abc123', expiresAt: Date.now() + 600_000, command: COMMAND, note: NOTE })));
  await act(async () => { await router.navigate('/loops/machines'); });
  await m.settle();
  return Object.assign(m, { go: async (path: string) => { await act(async () => { await router.navigate(path); }); await m.settle(); } });
}
const posts = (m: { net: { sent: { method: string; path: string }[] } }) => m.net.sent.filter((s) => s.method === 'POST' && s.path === '/api/machines/join-code').length;

test('each machine shows its state, its size and the projects it runs', async (t) => {
  const m = await screen(t, { machines: [machine({}), machine({ id: 'm2', name: 'Laptop', state: 'offline', status: w('machine_offline', 'offline', 'Not connected right now.'), detail: null, runs: [] })] });
  const v = m.view();
  assert.match(v, /Where the loops run\./);
  assert.match(v, /Server/); assert.match(v, /Ready for work\./); assert.match(v, /8 cores, 16 GB/); assert.match(v, /Runs Kaiju Planner, Notch/);
  assert.match(v, /Laptop/); assert.match(v, /Not connected right now\./); assert.match(v, /Runs no project yet\./);
  assert.ok(byText(m.box as Node_, 'button', 'Add a machine'));
});

test('with no machine it says so and the button still shows', async (t) => {
  const m = await screen(t, { machines: [] });
  assert.match(m.view(), /No machine has joined yet\./);
  assert.ok(byText(m.box as Node_, 'button', 'Add a machine'));
});

test('Add a machine posts once, shows the note and the exact command on the page, and Copy writes it', async (t) => {
  const written: string[] = [];
  const was = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async (s: string) => { written.push(s); } } } });
  t.after(() => { if (was) Object.defineProperty(globalThis, 'navigator', was); else delete (globalThis as any).navigator; });
  const m = await screen(t, { machines: [] });
  await press(byText(m.box as Node_, 'button', 'Add a machine')); await m.settle();
  assert.equal(posts(m), 1);
  assert.match(m.view(), /It works once, for 10 minutes\./);
  const field = find(m.box as Node_, (n) => n.nodeName === 'INPUT' && n.attributes.value === COMMAND || (n as any).value === COMMAND);
  assert.ok(field, 'the command is in a field');
  assert.equal(dialogs(m.box as Node_).length, 0);
  assert.match(m.view(), /works once and for 10 minutes/);
  await press(byText(m.box as Node_, 'button', 'Copy')); await m.settle();
  assert.deepEqual(written, [COMMAND]);
  assert.match(m.view(), /Copied\./);
});

test('pressing Add a machine again makes a fresh code', async (t) => {
  let n = 0;
  const m = await screen(t, { machines: [], join: () => json(201, { code: `c${++n}`, expiresAt: Date.now() + 600_000, command: `run ${n}`, note: NOTE }) });
  await press(byText(m.box as Node_, 'button', 'Add a machine')); await m.settle();
  await press(byText(m.box as Node_, 'button', 'Add a machine')); await m.settle();
  assert.equal(posts(m), 2);
  assert.ok(find(m.box as Node_, (x) => (x as any).value === 'run 2' || x.attributes.value === 'run 2'));
});

test('a refusal is shown in the server\'s words and no command', async (t) => {
  const m = await screen(t, { machines: [], join: () => json(403, { error: 'This sign-in can only read. Use the owner sign-in to add a machine.' }) });
  await press(byText(m.box as Node_, 'button', 'Add a machine')); await m.settle();
  assert.match(m.view(), /This sign-in can only read\./);
  assert.equal(m.view().includes('curl'), false);
  assert.equal(find(m.box as Node_, (n) => n.nodeName === 'INPUT'), undefined);
});

test('the section also shows on the page with no project', async (t) => {
  const m = await screen(t, { machines: [machine({})], loops: [] });
  await m.go('/loops');
  assert.match(m.view(), /No loops yet\./);
  await m.go('/loops/machines');
  assert.match(m.view(), /Where the loops run\./);
  assert.match(m.view(), /Server/);
  assert.ok(byText(m.box as Node_, 'button', 'Add a machine'));
});
