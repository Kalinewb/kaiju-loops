// The machine Change form: Save is its submit button (so Enter saves once), and a bad number is refused beside the fields.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { MachineEntry } from '../shared/machines.ts';

const { MachinesScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const w = (code: string, tech: string, plain: string) => ({ code, tech, plain });
const machine: MachineEntry = { id: 'm1', name: 'Server', state: 'ready', status: w('machine_ready', 'ready', 'Ready for work.'), detail: null, runs: [], lastSeenAt: 1, engineerSlots: 2, testSlots: 1 };

async function screen(t: TestContext) {
  const router = createMemoryRouter([{ path: '/loops/machines', element: createElement(MachinesScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  m.net.on('GET /api/loops', () => ({ loops: [] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('GET /api/machines', () => ({ machines: [machine] }));
  m.net.on('PATCH /api/machines/m1', () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'x-change-id': 'c1' } }));
  await act(async () => { await router.navigate('/loops/machines'); });
  await m.settle();
  await press(byText(m.box as Node_, 'button', 'Change')); await m.settle();
  return m;
}
const labelled = (m: { box: unknown }, label: string) => {
  const l = find(m.box as Node_, (n) => n.nodeName === 'LABEL' && n.textContent.trim() === label)!;
  const id = l.attributes.for ?? l.attributes.htmlFor ?? (props(l) as any).htmlFor;
  return find(m.box as Node_, (n) => n.nodeName === 'INPUT' && n.attributes.id === id)!;
};
const type = (n: Node_, value: string) => act(async () => { props(n).onChange({ target: { value }, currentTarget: { value } }); });
const patches = (m: { net: { sent: { method: string }[] } }) => m.net.sent.filter((s) => s.method === 'PATCH');
const form = (m: { box: unknown }) => find(m.box as Node_, (n) => n.nodeName === 'FORM')!;
const alert = (m: { box: unknown }) => (form(m).all() as Node_[]).find((n) => n.attributes.role === 'alert')?.textContent ?? '';

test('Save is the only submit button in the form', async (t) => {
  const m = await screen(t);
  const buttons = ((form(m).all() as Node_[]).filter((n) => n.nodeName === 'BUTTON'));
  const submits = buttons.filter((b) => props(b).type === 'submit');
  assert.equal(submits.length, 1);
  assert.equal(submits[0].textContent.trim(), 'Save');
  assert.equal(props(byText(m.box as Node_, 'button', 'Cancel')).type, 'button');
});

test('submitting the form (Enter) sends exactly one PATCH', async (t) => {
  const m = await screen(t);
  await type(labelled(m, 'Name'), 'Studio');
  await act(async () => { props(form(m)).onSubmit({ preventDefault() {} }); });
  await m.settle();
  assert.equal(patches(m).length, 1);
});

for (const [label, value, sentence] of [
  ['Tasks at once', '', 'Tasks at once must be a whole number from 0 to 16. Nothing was changed.'],
  ['Test runs at once', '2.5', 'Test runs at once must be a whole number from 0 to 16. Nothing was changed.'],
  ['Test runs at once', '17', 'Test runs at once must be a whole number from 0 to 16. Nothing was changed.'],
] as const) {
  test(`${label} of "${value}" is refused beside the fields and nothing is sent`, async (t) => {
    const m = await screen(t);
    await type(labelled(m, label), value);
    await press(byText(m.box as Node_, 'button', 'Save')); await m.settle();
    assert.equal(patches(m).length, 0);
    assert.equal(alert(m), sentence);
    assert.equal(props(labelled(m, label)).value, value);
  });
}

test('pressing Save sends one PATCH', async (t) => {
  const m = await screen(t);
  await type(labelled(m, 'Name'), 'Studio');
  await press(byText(m.box as Node_, 'button', 'Save')); await m.settle();
  assert.equal(patches(m).length, 1);
});
