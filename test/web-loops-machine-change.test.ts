// Loops, "Where the loops run.": each machine says how much it takes at once, and Change is an inline form that renames
// it or sets those numbers, sends only what changed, and offers Undo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { MachineEntry } from '../shared/machines.ts';

const { MachinesScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const w = (code: string, tech: string, plain: string) => ({ code, tech, plain });
const machine = (o: Partial<MachineEntry> = {}): MachineEntry => ({ id: 'm1', name: 'Server', state: 'ready', status: w('machine_ready', 'ready', 'Ready for work.'), detail: null, runs: [], lastSeenAt: 1, engineerSlots: 2, testSlots: 1, ...o });

async function screen(t: TestContext, machines: MachineEntry[]) {
  const router = createMemoryRouter([{ path: '/loops/machines', element: createElement(MachinesScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  m.net.on('GET /api/loops', () => ({ loops: [] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('GET /api/machines', () => ({ machines }));
  await act(async () => { await router.navigate('/loops/machines'); });
  await m.settle();
  return m;
}
const inputs = (m: { box: unknown }) => ((m.box as Node_).all() as Node_[]).filter((n) => n.nodeName === 'INPUT');
const labelled = (m: { box: unknown }, label: string) => {
  const l = find(m.box as Node_, (n) => n.nodeName === 'LABEL' && n.textContent.trim() === label);
  assert.ok(l, `label ${label}`);
  const id = l!.attributes.for ?? l!.attributes.htmlFor ?? (props(l) as any).htmlFor;
  const input = find(m.box as Node_, (n) => n.nodeName === 'INPUT' && n.attributes.id === id);
  assert.ok(input, `input for ${label}`);
  return input as Node_;
};
const type = (n: Node_, value: string) => act(async () => { props(n).onChange({ target: { value }, currentTarget: { value } }); });
const patches = (m: { net: { sent: { method: string }[] } }) => m.net.sent.filter((s) => s.method === 'PATCH');
const open = async (m: Awaited<ReturnType<typeof screen>>) => { await press(byText(m.box as Node_, 'button', 'Change')); await m.settle(); };

test('each machine says how many tasks and test runs it takes at once', async (t) => {
  const m = await screen(t, [machine(), machine({ id: 'm2', name: 'Laptop', engineerSlots: 1, testSlots: 0 })]);
  assert.match(m.view(), /Up to 2 tasks and 1 test run at once\./);
  assert.match(m.view(), /Up to 1 task and 0 test runs at once\./);
});

test('Change opens an inline form with the stored values, no dialog', async (t) => {
  const m = await screen(t, [machine()]);
  assert.equal(inputs(m).length, 0);
  assert.ok(find(m.box as Node_, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === 'Change Server'));
  await open(m);
  assert.equal(inputs(m).length, 3);
  assert.equal(dialogs(m.box as Node_).length, 0);
  assert.equal((labelled(m, 'Name') as any).value ?? props(labelled(m, 'Name')).value, 'Server');
  assert.equal(String(props(labelled(m, 'Tasks at once')).value), '2');
  assert.equal(String(props(labelled(m, 'Test runs at once')).value), '1');
});

test('Save sends one PATCH with only the changed keys, offers Undo and reads the list again', async (t) => {
  const m = await screen(t, [machine()]);
  m.net.on('PATCH /api/machines/m1', () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'x-change-id': 'c1' } }));
  m.net.on('POST /api/undo/c1', () => ({ ok: true }));
  await open(m);
  await type(labelled(m, 'Name'), '  Studio ');
  await type(labelled(m, 'Tasks at once'), '3');
  const before = m.net.sent.filter((s) => s.method === 'GET' && s.path === '/api/machines').length;
  await press(byText(m.box as Node_, 'button', 'Save')); await m.settle();
  const sent = patches(m);
  assert.equal(sent.length, 1);
  assert.equal((sent[0] as any).path, '/api/machines/m1');
  assert.deepEqual((sent[0] as any).body, { name: 'Studio', engineer_slots: 3 });
  assert.match(m.view(), /Studio saved\./);
  assert.equal(inputs(m).length, 0);
  assert.ok(m.net.sent.filter((s) => s.method === 'GET' && s.path === '/api/machines').length > before);
  await press(byText(m.box as Node_, 'button', 'Undo')); await m.settle();
  assert.equal(m.net.sent.filter((s) => s.method === 'POST' && s.path === '/api/undo/c1').length, 1);
});

test('Save with nothing changed sends nothing and says so', async (t) => {
  const m = await screen(t, [machine()]);
  await open(m);
  await press(byText(m.box as Node_, 'button', 'Save')); await m.settle();
  assert.equal(patches(m).length, 0);
  assert.match(m.view(), /Nothing was changed\./);
  assert.equal(inputs(m).length, 0);
});

test('a refusal shows the server\'s words and keeps the form open with what was typed', async (t) => {
  const m = await screen(t, [machine()]);
  const msg = 'Tasks at once must be a whole number from 0 to 16. Nothing was changed.';
  m.net.on('PATCH /api/machines/m1', () => json(400, { error: msg }));
  await open(m);
  await type(labelled(m, 'Name'), 'Studio');
  await type(labelled(m, 'Tasks at once'), '99');
  await press(byText(m.box as Node_, 'button', 'Save')); await m.settle();
  assert.match(m.view(), /must be a whole number from 0 to 16\. Nothing was changed\./);
  assert.ok(find(m.box as Node_, (n) => n.attributes.role === 'alert' && n.textContent.includes('Nothing was changed')));
  assert.equal(inputs(m).length, 3);
  assert.equal(props(labelled(m, 'Name')).value, 'Studio');
});

test('Cancel closes the form and sends nothing', async (t) => {
  const m = await screen(t, [machine()]);
  await open(m);
  await type(labelled(m, 'Name'), 'Studio');
  await press(byText(m.box as Node_, 'button', 'Cancel')); await m.settle();
  assert.equal(patches(m).length, 0);
  assert.equal(inputs(m).length, 0);
});
