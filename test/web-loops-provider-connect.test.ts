// Loops, "AI providers": Connect adds an OpenAI-compatible address from a Name and Address form, with Undo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { ProviderEntry } from '../shared/providers.ts';

const { ProvidersScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const PATH = '/api/providers/connect';
const ADDED = 'Added Local model. Save its key to connect it.';
const ADDRESS = 'http://127.0.0.1:11434/v1';
const w = (code: string, tech: string, plain: string) => ({ code, tech, plain });
const claude: ProviderEntry = {
  id: 'claude', kind: 'claude', name: 'Claude', how: 'Claude · your Claude plan', connected: true, machines: 1, hasKey: false, usedBy: 1,
  status: w('provider_connected', 'connected: 1 machine ready', 'Connected and ready.'), note: null,
};
const local: ProviderEntry = {
  ...claude, id: 'p9', kind: 'openai-compat', name: 'Local model', how: 'OpenAI-compatible address', connected: false, machines: 0, usedBy: 0,
  status: w('provider_needs_key', 'no key kept', 'Needs a key.'),
};

async function screen(t: TestContext, rows: () => ProviderEntry[] = () => [claude]) {
  const router = createMemoryRouter([{ path: '/loops/providers', element: createElement(ProvidersScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  m.net.on('GET /api/loops', () => ({ loops: [] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('GET /api/machines', () => ({ machines: [] }));
  m.net.on('GET /api/providers', () => ({ providers: rows(), people: 1 }));
  await act(async () => { await router.navigate('/loops/providers'); });
  await m.settle();
  return m;
}

const box = (m: Mounted) => m.box as Node_;
const button = (m: Mounted, label: string) => byText(box(m), 'button', label);
const input = (m: Mounted, name: string) => {
  const label = find(box(m), (n) => n.nodeName === 'LABEL' && n.textContent.trim() === name);
  return label && find(box(m), (n) => n.nodeName === 'INPUT' && props(n).id === props(label).htmlFor);
};
const type = (m: Mounted, name: string, value: string) => act(async () => { props(input(m, name)!).onChange({ target: { value }, currentTarget: { value } }); });
const click = async (m: Mounted, label: string) => { await press(button(m, label)); await m.settle(); };
const posts = (m: Mounted) => m.net.sent.filter((s) => s.method !== 'GET' && s.path.startsWith('/api/'));
const reads = (m: Mounted) => m.net.sent.filter((s) => s.method === 'GET' && s.path === '/api/providers').length;
const alert = (m: Mounted) => find(box(m), (n) => n.attributes.role === 'alert' && n.textContent !== '');
const active = () => (globalThis as any).document.activeElement;
/** The reply to an add, with the change id the server sends in its header. */
const added = () => new Response(JSON.stringify({ changeId: 'c1', id: 'p9', note: { tech: 'provider added', plain: ADDED } }), { status: 201, headers: { 'x-change-id': 'c1' } });

async function fill(m: Mounted) {
  await click(m, 'Connect');
  await type(m, 'Name', 'Local model');
  await type(m, 'Address', ADDRESS);
}

test('the row says what it is, and Connect opens a form with the keyboard in Name', async (t) => {
  const m = await screen(t);
  assert.match(m.view(), /Any OpenAI-compatible address/);
  assert.match(m.view(), /A local model or any service that speaks the OpenAI way\./);
  assert.ok(!input(m, 'Name'), 'no form yet');
  await click(m, 'Connect');
  assert.ok(active() === input(m, 'Name'), 'Name has the keyboard');
  assert.equal(props(input(m, 'Name')!).maxLength, 60);
  assert.equal(props(input(m, 'Address')!).type, 'url');
  assert.match(m.view(), /It starts with http:\/\/ or https:\/\/\. Do not put the key here; you save it next\./);
  assert.equal(props(button(m, 'Add')!).type, 'submit');
});

test('Add sends the name and address once, offers Undo, reads again and returns to Connect', async (t) => {
  let rows = [claude];
  const m = await screen(t, () => rows);
  m.net.on(`POST ${PATH}`, () => { rows = [claude, local]; return added(); });
  m.net.on('POST /api/undo/c1', () => { rows = [claude]; return { ok: true }; });
  await fill(m);
  const before = reads(m);
  await click(m, 'Add');
  assert.deepEqual(posts(m), [{ method: 'POST', path: PATH, body: { name: 'Local model', base_url: ADDRESS } }]);
  assert.ok(m.view().includes(ADDED));
  assert.ok(reads(m) > before, 'the providers are read again');
  assert.ok(!input(m, 'Name'), 'the form is closed');
  assert.ok(active() === button(m, 'Connect'), 'Connect has the keyboard');
  await click(m, 'Undo');
  assert.ok(posts(m).some((s) => s.method === 'POST' && s.path === '/api/undo/c1'), 'the change is undone');
});

test('blank fields send nothing and ask for both', async (t) => {
  const m = await screen(t);
  await click(m, 'Connect');
  await click(m, 'Add');
  assert.equal(alert(m)?.textContent, 'Give it a name and an address.');
  await type(m, 'Name', '   ');
  await type(m, 'Address', ADDRESS);
  await click(m, 'Add');
  await type(m, 'Name', 'Local model');
  await type(m, 'Address', ' ');
  await click(m, 'Add');
  assert.equal(alert(m)?.textContent, 'Give it a name and an address.');
  assert.ok(active() === alert(m), 'the alert has the keyboard');
  assert.deepEqual(posts(m), []);
});

for (const status of [400, 409]) {
  test(`a ${status} refusal shows its words in the focused alert and keeps what was typed`, async (t) => {
    const m = await screen(t);
    m.net.on(`POST ${PATH}`, () => json(status, { error: 'That address cannot be used.' }));
    await fill(m);
    await click(m, 'Add');
    assert.equal(alert(m)?.textContent, 'That address cannot be used.');
    assert.equal(props(alert(m)!).tabIndex, -1);
    assert.ok(active() === alert(m), 'the alert has the keyboard');
    assert.equal(props(input(m, 'Name')!).value, 'Local model');
    assert.equal(props(input(m, 'Address')!).value, ADDRESS);
  });
}

test('Cancel closes the form, returns to Connect and sends nothing', async (t) => {
  const m = await screen(t);
  await fill(m);
  await click(m, 'Cancel');
  assert.ok(!input(m, 'Name'), 'the form is closed');
  assert.ok(active() === button(m, 'Connect'), 'Connect has the keyboard');
  assert.deepEqual(posts(m), []);
});

test('with no provider the Connect row still shows, and keeps the keyboard when the first one is added', async (t) => {
  let rows: ProviderEntry[] = [];
  const m = await screen(t, () => rows);
  assert.match(m.view(), /Any OpenAI-compatible address/);
  m.net.on(`POST ${PATH}`, () => { rows = [local]; return added(); });
  await fill(m);
  await click(m, 'Add');
  assert.match(m.view(), /Needs a key\./);
  assert.ok(active() === button(m, 'Connect'), 'Connect has the keyboard');
});
