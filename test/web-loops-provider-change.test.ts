// Loops, "AI providers": "Change or remove" corrects the name and address of an OpenAI-compatible provider, or removes it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { ProviderEntry } from '../shared/providers.ts';

const { ProvidersScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const PATH = '/api/providers/or%201';
const KEY_LINE = 'Removing it also removes its key. Undo brings it back without the key.';
const w = (code: string, tech: string, plain: string) => ({ code, tech, plain });
const provider = (o: Partial<ProviderEntry> = {}): ProviderEntry => ({
  id: 'or 1', kind: 'openai-compat', name: 'Router', how: 'https://router.example/v1', connected: false, machines: 0, hasKey: false, usedBy: 0,
  status: w('provider_needs_key', 'no key kept', 'Needs a key.'), note: null, ...o,
});
const recorded = (note: string) => new Response(JSON.stringify({ changeId: 'c 1', note: w('n', 'n', note) }), { status: 200, headers: { 'x-change-id': 'c 1' } });

async function screen(t: TestContext, rows: () => ProviderEntry[] = () => [provider()]) {
  const router = createMemoryRouter([{ path: '/loops/providers', element: createElement(ProvidersScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  m.net.on('GET /api/loops', () => ({ loops: [] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('GET /api/machines', () => ({ machines: [] }));
  m.net.on('GET /api/providers', () => ({ providers: rows(), people: 1 }));
  m.net.on('POST /api/undo/c%201', () => ({ ok: true }));
  await act(async () => { await router.navigate('/loops/providers'); });
  await m.settle();
  return m;
}

const box = (m: Mounted) => m.box as Node_;
const opener = (m: Mounted) => find(box(m), (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === 'Change or remove Router');
const form = (m: Mounted) => find(box(m), (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === 'Change or remove Router');
const input = (m: Mounted, label: string) => {
  const f = form(m)!;
  const l = find(f, (n) => n.nodeName === 'LABEL' && n.textContent.trim() === label)!;
  return find(f, (n) => n.nodeName === 'INPUT' && props(n).id === props(l).htmlFor)!;
};
const type = (m: Mounted, label: string, value: string) => act(async () => { props(input(m, label)).onChange({ target: { value }, currentTarget: { value } }); });
const open = async (m: Mounted) => { await press(opener(m)); await m.settle(); };
const click = async (m: Mounted, label: string) => { await press(byText(form(m)!, 'button', label)); await m.settle(); };
const changes = (m: Mounted) => m.net.sent.filter((s) => s.method !== 'GET' && s.path.startsWith('/api/providers'));
const reads = (m: Mounted) => m.net.sent.filter((s) => s.method === 'GET' && s.path === '/api/providers').length;
const alert = (m: Mounted) => find(box(m), (n) => n.attributes.role === 'alert' && n.textContent !== '');
const active = () => (globalThis as any).document.activeElement;
const undo = async (m: Mounted) => { await press(byText(box(m), 'button', 'Undo')); await m.settle(); };
const undone = (m: Mounted) => m.net.sent.filter((s) => s.method === 'POST' && s.path === '/api/undo/c%201');

test('folded there is no form and no request; open, the fields hold what is stored and Name has the keyboard', async (t) => {
  const m = await screen(t);
  assert.equal(opener(m)?.textContent, 'Change or remove');
  assert.equal(opener(m)?.attributes['aria-expanded'], 'false');
  assert.ok(!form(m), 'no form while folded');
  const before = m.net.sent.length;
  await open(m);
  assert.equal(m.net.sent.length, before, 'opening asks the server nothing');
  assert.equal(props(input(m, 'Name')).value, 'Router');
  assert.equal(props(input(m, 'Name')).maxLength, 60);
  assert.equal(props(input(m, 'Address')).value, 'https://router.example/v1');
  assert.match(form(m)!.textContent, /It starts with http:\/\/ or https:\/\/\. Do not put the key here\./);
  assert.ok(active() === input(m, 'Name'), 'Name has the keyboard');
});

test('an address that is not shown leaves the field empty', async (t) => {
  const m = await screen(t, () => [provider({ how: 'an address you give' })]);
  await open(m);
  assert.equal(props(input(m, 'Address')).value, '');
});

test('another kind of provider has no such button', async (t) => {
  const m = await screen(t, () => [provider({ id: 'claude', kind: 'claude-code', name: 'Claude' })]);
  assert.match(m.view(), /Claude/);
  assert.ok(!byText(box(m), 'button', 'Change or remove'));
});

test('a new name sends one PATCH with only the name, and Undo posts the change id', async (t) => {
  let name = 'Router';
  const m = await screen(t, () => [provider({ name })]);
  m.net.on(`PATCH ${PATH}`, () => { name = 'Local'; return recorded('Changed Local.'); });
  await open(m);
  await type(m, 'Name', ' Local ');
  const before = reads(m);
  const save = byText(form(m)!, 'button', 'Save')!;
  assert.equal(props(save).type, 'submit');
  await act(async () => { const e = { preventDefault() {} }; props(save).onClick(e); props(save).onClick(e); });
  await m.settle();
  assert.deepEqual(changes(m), [{ method: 'PATCH', path: PATH, body: { name: 'Local' } }]);
  assert.ok(m.view().includes('Changed Local.'));
  assert.ok(reads(m) > before, 'the providers are read again');
  const button = find(box(m), (n) => n.attributes['aria-label'] === 'Change or remove Local');
  assert.ok(button && active() === button, 'the keyboard is back on the button');
  await undo(m);
  assert.equal(undone(m).length, 1);
});

test('a new address sends only base_url, and a reply without a change id offers no Undo', async (t) => {
  const m = await screen(t);
  m.net.on(`PATCH ${PATH}`, () => ({ changeId: null, note: w('n', 'n', 'That is saved already.') }));
  await open(m);
  await type(m, 'Address', 'http://localhost:11434/v1');
  await click(m, 'Save');
  assert.deepEqual(changes(m), [{ method: 'PATCH', path: PATH, body: { base_url: 'http://localhost:11434/v1' } }]);
  assert.ok(m.view().includes('That is saved already.'));
  assert.ok(!byText(box(m), 'button', 'Undo'));
});

test('nothing changed sends nothing and closes the form', async (t) => {
  const m = await screen(t);
  await open(m);
  await click(m, 'Save');
  assert.deepEqual(changes(m), []);
  assert.ok(!form(m));
  assert.ok(active() === opener(m), 'the keyboard is back on the button');
});

test('a blank name or address sends nothing and says why', async (t) => {
  for (const label of ['Name', 'Address']) {
    await t.test(label, async (t) => {
      const m = await screen(t);
      await open(m);
      await type(m, label, '  ');
      await click(m, 'Save');
      assert.deepEqual(changes(m), []);
      assert.equal(alert(m)?.textContent, 'Give it a name and an address.');
      assert.ok(active() === alert(m), 'the line has the keyboard');
    });
  }
});

test('Remove sends one DELETE, offers Undo and leaves the keyboard on the heading, with no dialog', async (t) => {
  let gone = false;
  const m = await screen(t, () => (gone ? [] : [provider()]));
  m.net.on(`DELETE ${PATH}`, () => { gone = true; return recorded('Removed Router.'); });
  await open(m);
  assert.equal(dialogs(box(m)).length, 0);
  const remove = byText(form(m)!, 'button', 'Remove Router')!;
  await act(async () => { props(remove).onClick(); props(remove).onClick(); });
  await m.settle();
  assert.deepEqual(changes(m), [{ method: 'DELETE', path: PATH, body: undefined }]);
  assert.equal(dialogs((globalThis as any).document.body).length, 0);
  assert.ok(!opener(m) && !form(m), 'the row is gone');
  assert.ok(m.view().includes('Removed Router.'));
  const heading = byText(box(m), 'h2', 'AI providers')!;
  assert.equal(heading.attributes.tabindex, '-1');
  assert.ok(active() === heading, 'the heading has the keyboard');
  await undo(m);
  assert.equal(undone(m).length, 1);
});

test('a refused removal shows the words of the server, and the row and the typed text stay', async (t) => {
  const m = await screen(t);
  m.net.on(`DELETE ${PATH}`, () => json(409, { error: 'Somebody still uses Router.' }));
  await open(m);
  await type(m, 'Name', 'Half typed');
  await click(m, 'Remove Router');
  assert.equal(alert(m)?.textContent, 'Somebody still uses Router.');
  assert.ok(active() === alert(m), 'the line has the keyboard');
  assert.equal(props(input(m, 'Name')).value, 'Half typed');
  await click(m, 'Remove Router');
  assert.equal(changes(m).length, 2, 'it can be tried again');
});

test('the line about the key shows only when a key is saved', async (t) => {
  for (const hasKey of [false, true]) {
    await t.test(`hasKey ${hasKey}`, async (t) => {
      const m = await screen(t, () => [provider({ hasKey })]);
      await open(m);
      assert.equal(form(m)!.textContent.includes(KEY_LINE), hasKey);
    });
  }
});

test('Cancel closes the form and gives the keyboard back to the button', async (t) => {
  const m = await screen(t);
  await open(m);
  await type(m, 'Name', 'Other');
  await click(m, 'Cancel');
  assert.ok(!form(m));
  assert.deepEqual(changes(m), []);
  assert.ok(active() === opener(m), 'the keyboard is back on the button');
  await open(m);
  assert.equal(props(input(m, 'Name')).value, 'Router');
});
