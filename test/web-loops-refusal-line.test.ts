// Loops: every form says a refusal on the one shared line, which takes the keyboard for each new refusal, and the line to
// run on a new computer looks like the other fields (lawsofux: Law of Similarity).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { field } from '../web/src/screens/loops/field.ts';

const { MachinesScreen, ProvidersScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

async function screen(t: TestContext, at: '/loops/providers' | '/loops/machines') {
  const router = createMemoryRouter([{ path: '/loops/providers', element: createElement(ProvidersScreen) }, { path: '/loops/machines', element: createElement(MachinesScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  const status = { code: 'machine_ready', tech: 'ready', plain: 'Ready for work.' };
  m.net.on('GET /api/loops', () => ({ loops: [] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('GET /api/machines', () => ({ machines: [{ id: 'm1', name: 'Server', state: 'ready', status, detail: null, runs: [], lastSeenAt: 1, engineerSlots: 2, testSlots: 1 }] }));
  m.net.on('GET /api/providers', () => ({ providers: [], people: 1 }));
  await act(async () => { await router.navigate(at); });
  await m.settle();
  return m;
}

const root = (m: Mounted) => m.box as Node_;
const active = () => (globalThis as any).document.activeElement;
const click = async (m: Mounted, label: string) => { await press(byText(root(m), 'button', label)); await m.settle(); };
const input = (m: Mounted, id: string) => find(root(m), (n) => n.nodeName === 'INPUT' && n.attributes.id === id)!;
const type = (m: Mounted, id: string, value: string) => act(async () => { props(input(m, id)).onChange({ target: { value }, currentTarget: { value } }); });

/** Presses the button twice, moving the keyboard away in between: each time the line with these words takes it. */
async function refusedTwice(m: Mounted, button: string, words: string, away: string) {
  for (const time of ['first', 'second']) {
    (input(m, away) as any).focus();
    assert.ok(active() === input(m, away), 'the keyboard is elsewhere before the press');
    await click(m, button);
    const line = find(root(m), (n) => n.attributes.role === 'alert' && n.textContent.includes(words));
    assert.ok(line, `the ${time} refusal is shown`);
    assert.ok(active() === line, `the ${time} refusal has the keyboard`);
  }
}

test('no file of the Loops screen draws its own refusal line that takes the keyboard', () => {
  const folder = new URL('../web/src/screens/loops/', import.meta.url);
  const files = readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f));
  assert.ok(files.includes('Machines.tsx'), 'the folder was read');
  for (const file of files) {
    const source = readFileSync(new URL(file, folder), 'utf8');
    // A JSX tag may hold `>` inside an arrow function, so the whole line is read, not only the tag.
    const own = source.split('\n').filter((l) => l.includes('role="alert"') && l.includes('tabIndex={-1}'));
    assert.deepEqual(own, [], file);
  }
});

test('a provider form: each refusal takes the keyboard, also one with the same words', async (t) => {
  const m = await screen(t, '/loops/providers');
  m.net.on('POST /api/providers/connect', () => json(409, { error: 'That name is taken.' }));
  await click(m, 'Connect');
  await refusedTwice(m, 'Add', 'Give it a name and an address.', 'connect-provider-address');
  await type(m, 'connect-provider-name', 'Local');
  await type(m, 'connect-provider-address', 'https://router.example/v1');
  await refusedTwice(m, 'Add', 'That name is taken.', 'connect-provider-address');
});

test('a computer\'s form: each refusal takes the keyboard, also one with the same words', async (t) => {
  const m = await screen(t, '/loops/machines');
  m.net.on('PATCH /api/machines/m1', () => json(400, { error: 'That name is taken.' }));
  await press(find(root(m), (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === 'Change Server')!);
  await m.settle();
  await type(m, 'machine-tasks-m1', '99');
  await refusedTwice(m, 'Save', 'whole number', 'machine-tests-m1');
  await type(m, 'machine-tasks-m1', '2');
  await type(m, 'machine-name-m1', 'Studio');
  await refusedTwice(m, 'Save', 'That name is taken.', 'machine-tests-m1');
});

test('the line for a new computer looks like the other fields and is read-only text a person can copy', async (t) => {
  const m = await screen(t, '/loops/machines');
  const command = 'curl https://vib.example/join | sh';
  m.net.on('POST /api/machines/join-code', () => ({ command, note: 'Run this on the new computer.', expiresAt: Date.now() + 60_000 }));
  await click(m, 'Add a machine');
  const line = find(root(m), (n) => n.nodeName === 'INPUT' && n.attributes['aria-label'] === 'The line to run on the new computer')!;
  const classes = String(props(line).className).split(' ');
  for (const c of [...field.split(' '), 'mono', 'min-w-0', 'flex-1']) assert.ok(classes.includes(c), c);
  assert.equal(props(line).readOnly, true);
  assert.equal(props(line).value, command);
  assert.ok(!props(line).disabled, 'it can still be selected');
  assert.ok(byText(root(m), 'button', 'Copy'), 'Copy is there');
});
