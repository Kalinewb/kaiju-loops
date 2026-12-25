// Loops, "AI providers": the key of an OpenAI-compatible provider, saved and removed. The key never shows on the page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, json, mount, press, props, store } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { ProviderEntry } from '../shared/providers.ts';

const { ProvidersScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const KEY = 'sk-test-xyz';
const PATH = '/api/providers/or%201/key';
const SAVED = 'Key saved. It is kept only on this server, never in the database.';
const w = (code: string, tech: string, plain: string) => ({ code, tech, plain });
const provider = (o: Partial<ProviderEntry> = {}): ProviderEntry => ({
  id: 'or 1', kind: 'openai-compat', name: 'Router', how: 'OpenAI-compatible address', connected: false, machines: 0, hasKey: false, usedBy: 0,
  status: w('provider_needs_key', 'no key kept', 'Needs a key.'), note: null, ...o,
});

async function screen(t: TestContext, row: () => ProviderEntry) {
  const router = createMemoryRouter([{ path: '/loops/providers', element: createElement(ProvidersScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  m.net.on('GET /api/loops', () => ({ loops: [] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('GET /api/machines', () => ({ machines: [] }));
  m.net.on('GET /api/providers', () => ({ providers: [row()], people: 1 }));
  await act(async () => { await router.navigate('/loops/providers'); });
  await m.settle();
  return m;
}

const box = (m: Mounted) => m.box as Node_;
const input = (m: Mounted) => {
  const label = find(box(m), (n) => n.nodeName === 'LABEL' && n.textContent.trim() === 'Key');
  return label && find(box(m), (n) => n.nodeName === 'INPUT' && props(n).id === props(label).htmlFor);
};
const type = (m: Mounted, value: string) => act(async () => { props(input(m)!).onChange({ target: { value }, currentTarget: { value } }); });
const click = async (m: Mounted, label: string) => { await press(byText(box(m), 'button', label)); await m.settle(); };
const changes = (m: Mounted) => m.net.sent.filter((s) => s.method !== 'GET' && s.path.startsWith('/api/providers'));
const reads = (m: Mounted) => m.net.sent.filter((s) => s.method === 'GET' && s.path === '/api/providers').length;
const alert = (m: Mounted) => find(box(m), (n) => n.attributes.role === 'alert' && n.textContent !== '');
const active = () => (globalThis as any).document.activeElement;

test('Save key sends the key once, says it is saved, empties the field and reads the providers again', async (t) => {
  let hasKey = false;
  const m = await screen(t, () => provider({ hasKey }));
  m.net.on(`PUT ${PATH}`, () => { hasKey = false; return { ok: true, note: w('provider_key_saved', 'saved', SAVED) }; });
  assert.ok(input(m), 'the Key field');
  assert.equal(props(input(m)!).type, 'password');
  assert.equal(props(input(m)!).autoComplete, 'off');
  assert.equal(props(byText(box(m), 'button', 'Save key')!).type, 'submit');
  await type(m, KEY);
  const before = reads(m);
  await click(m, 'Save key');
  assert.deepEqual(changes(m), [{ method: 'PUT', path: PATH, body: { api_key: KEY } }]);
  assert.ok(m.view().includes(SAVED));
  assert.equal(props(input(m)!).value, '');
  assert.ok(reads(m) > before, 'the providers are read again');
  assert.doesNotMatch(m.view(), /sk-test-xyz/);
  assert.ok(![...store.values()].some((v) => v.includes(KEY)), 'the key is not stored');
});

test('after a save the saved line shows and Remove key has the keyboard', async (t) => {
  let hasKey = false;
  const m = await screen(t, () => provider({ hasKey }));
  m.net.on(`PUT ${PATH}`, () => { hasKey = true; return { ok: true, note: w('provider_key_saved', 'saved', SAVED) }; });
  await type(m, KEY);
  await act(async () => { props(find(box(m), (n) => n.nodeName === 'FORM')!).onSubmit({ preventDefault() {} }); });
  await m.settle();
  assert.equal(changes(m).length, 1);
  assert.match(m.view(), /A key is saved on this server\./);
  assert.ok(active() === byText(box(m), 'button', 'Remove key'), 'Remove key has the keyboard');
});

test('a blank field sends nothing and asks for the key', async (t) => {
  const m = await screen(t, () => provider());
  await type(m, '   ');
  await click(m, 'Save key');
  assert.deepEqual(changes(m), []);
  assert.equal(alert(m)?.textContent, 'Type the key first.');
  assert.ok(active() === alert(m), 'the refusal line has the keyboard');
});

test('a refusal shows the words of the server and takes the keyboard', async (t) => {
  const m = await screen(t, () => provider());
  m.net.on(`PUT ${PATH}`, () => json(409, { error: 'This provider takes no key.' }));
  await type(m, KEY);
  await click(m, 'Save key');
  assert.equal(alert(m)?.textContent, 'This provider takes no key.');
  assert.ok(active() === alert(m), 'the refusal line has the keyboard');
  assert.doesNotMatch(m.view(), /sk-test-xyz/);
});

test('a saved key can be removed', async (t) => {
  let hasKey = true;
  const m = await screen(t, () => provider({ hasKey }));
  m.net.on(`DELETE ${PATH}`, () => { hasKey = false; return { ok: true, note: w('provider_key_removed', 'removed', 'Key removed.') }; });
  assert.match(m.view(), /A key is saved on this server\./);
  assert.ok(!input(m), 'no Key field while one is saved');
  await click(m, 'Remove key');
  assert.deepEqual(changes(m), [{ method: 'DELETE', path: PATH, body: undefined }]);
  assert.match(m.view(), /Key removed\./);
  assert.ok(input(m), 'the Key field is back');
  assert.ok(active() === input(m), 'the Key field has the keyboard');
});

test('another kind of provider has no Key field', async (t) => {
  const m = await screen(t, () => provider({ id: 'claude', kind: 'claude-code', name: 'Claude' }));
  assert.match(m.view(), /Claude/);
  assert.ok(!input(m), 'no Key field');
  assert.ok(!byText(box(m), 'button', 'Save key'), 'no Save key');
});
