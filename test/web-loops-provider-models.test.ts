// Loops, "AI providers": the models of an OpenAI-compatible provider, each with a strength, saved with Undo.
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

const PATH = '/api/providers/or%201/models';
const SAVED = 'Models saved.';
const SAME = 'These models are already saved, so nothing was changed.';
const BAD = 'Each model needs a name and a strength, and a name only once. Nothing was changed.';
const w = (code: string, tech: string, plain: string) => ({ code, tech, plain });
const provider = (o: Partial<ProviderEntry> = {}): ProviderEntry => ({
  id: 'or 1', kind: 'openai-compat', name: 'Router', how: 'OpenAI-compatible address', connected: false, machines: 0, hasKey: true, usedBy: 0,
  status: w('provider_needs_key', 'no key kept', 'Needs a key.'), note: null, ...o,
});
const MODELS = [{ id: 'big-model', tier: 'strong', label: 'Big one' }, { id: 'tiny', tier: 'small', label: 'tiny' }];

const box = (m: Mounted) => m.box as Node_;
const all = (m: Mounted, what: (n: Node_) => boolean) => (box(m).all() as Node_[]).filter(what);
const active = () => (globalThis as any).document.activeElement;
const button = (m: Mounted, label: string) => find(box(m), (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label) ?? byText(box(m), 'button', label);
const click = async (m: Mounted, label: string) => { await press(button(m, label)); await m.settle(); };
/** The controls under the labels with this text, in the order of the lines. */
const controls = (m: Mounted, label: string) => all(m, (n) => n.nodeName === 'LABEL' && n.textContent.trim() === label)
  .map((l) => find(box(m), (n) => n.attributes.id === props(l).htmlFor)!);
const names = (m: Mounted) => controls(m, 'Model name');
const strengths = (m: Mounted) => controls(m, 'Strength');
const set = (n: Node_, value: string) => act(async () => { props(n).onChange({ target: { value }, currentTarget: { value } }); });
const reads = (m: Mounted, path: string) => m.net.sent.filter((s) => s.method === 'GET' && s.path === path).length;
const puts = (m: Mounted) => m.net.sent.filter((s) => s.method === 'PUT');
const alert = (m: Mounted) => find(box(m), (n) => n.attributes.role === 'alert' && n.textContent !== '');
const answer = (changeId: string | null, plain: string) => new Response(JSON.stringify({ changeId, models: [], note: w('n', 'n', plain) }), { status: 200, headers: changeId ? { 'x-change-id': changeId } : {} });
// Lists read again 60 ms after a change.
const later = async (m: Mounted) => { await act(async () => { await new Promise((r) => setTimeout(r, 120)); }); await m.settle(); };

async function screen(t: TestContext, models: object[] = MODELS, row = provider()) {
  const router = createMemoryRouter([{ path: '/loops/providers', element: createElement(ProvidersScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  m.net.on('GET /api/loops', () => ({ loops: [] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('GET /api/machines', () => ({ machines: [] }));
  m.net.on('GET /api/providers', () => ({ providers: [row], people: 1 }));
  m.net.on(`GET ${PATH}`, () => ({ models }));
  await act(async () => { await router.navigate('/loops/providers'); });
  await m.settle();
  return m;
}

test('nothing is read before Models is pressed, then each model shows with its strength', async (t) => {
  const m = await screen(t);
  assert.match(m.view(), /People who use this AI provider work with the models you list here\./);
  assert.equal(reads(m, PATH), 0);
  await click(m, 'Models of Router');
  assert.equal(reads(m, PATH), 1);
  assert.deepEqual(names(m).map((n) => props(n).value), ['big-model', 'tiny']);
  assert.deepEqual(strengths(m).map((n) => props(n).value), ['strong', 'small']);
  assert.equal(m.view().split('Exactly as the service writes it.').length, 2, 'the hint is on the first line only');
  assert.ok(button(m, 'Remove big-model') && button(m, 'Remove tiny'));
  assert.ok(active() === names(m)[0], 'the first name has the keyboard');
  await click(m, 'Cancel');
  assert.ok(active() === button(m, 'Models of Router'), 'Models has the keyboard');
  assert.deepEqual(puts(m), []);
});

test('an added model is saved with the whole list, with Undo', async (t) => {
  const m = await screen(t);
  m.net.on(`PUT ${PATH}`, () => answer('c1', SAVED));
  m.net.on('POST /api/undo/c1', () => ({ ok: true }));
  await click(m, 'Models of Router');
  await click(m, 'Add a model');
  assert.ok(active() === names(m)[2], 'the new name has the keyboard');
  assert.equal(props(strengths(m)[2]!).value, 'standard');
  assert.ok(button(m, 'Remove line 3'));
  await set(names(m)[2]!, 'local-std');
  const before = reads(m, '/api/providers');
  await click(m, 'Save models');
  await later(m);
  assert.deepEqual(puts(m), [{ method: 'PUT', path: PATH, body: { models: [
    { id: 'big-model', tier: 'strong', label: 'Big one' }, { id: 'tiny', tier: 'small' }, { id: 'local-std', tier: 'standard' },
  ] } }]);
  assert.ok(m.view().includes(SAVED));
  assert.ok(reads(m, '/api/providers') > before, 'the providers are read again');
  assert.equal(names(m).length, 0, 'the form is closed');
  assert.ok(active() === button(m, 'Models of Router'), 'Models has the keyboard');
  await click(m, 'Undo');
  assert.equal(m.net.sent.filter((s) => s.method === 'POST' && s.path === '/api/undo/c1').length, 1);
});

test('a label is not sent for a line whose name was edited', async (t) => {
  const m = await screen(t);
  m.net.on(`PUT ${PATH}`, () => answer('c1', SAVED));
  await click(m, 'Models of Router');
  await set(names(m)[0]!, 'other-model');
  await set(strengths(m)[1]!, 'standard');
  await click(m, 'Save models');
  assert.deepEqual(puts(m)[0]!.body, { models: [{ id: 'other-model', tier: 'strong' }, { id: 'tiny', tier: 'standard' }] });
});

test('a blank line is left out, and removing every line sends an empty list', async (t) => {
  const m = await screen(t);
  m.net.on(`PUT ${PATH}`, () => answer('c1', SAVED));
  await click(m, 'Models of Router');
  await click(m, 'Add a model');
  await set(names(m)[2]!, '   ');
  await click(m, 'Save models');
  assert.equal(puts(m)[0]!.body.models.length, 2);
  await click(m, 'Models of Router');
  await click(m, 'Remove big-model');
  assert.ok(active() === button(m, 'Add a model'), 'Add a model has the keyboard');
  await click(m, 'Remove tiny');
  await click(m, 'Save models');
  assert.deepEqual(puts(m)[1]!.body, { models: [] });
});

test('with no models there is one blank line of standard strength', async (t) => {
  const m = await screen(t, []);
  await click(m, 'Models of Router');
  assert.deepEqual(names(m).map((n) => props(n).value), ['']);
  assert.equal(props(strengths(m)[0]!).value, 'standard');
  assert.ok(button(m, 'Remove line 1'));
});

test('a refusal shows the words of the server and keeps what was typed', async (t) => {
  const m = await screen(t);
  m.net.on(`PUT ${PATH}`, () => json(400, { error: BAD }));
  await click(m, 'Models of Router');
  await set(names(m)[1]!, 'big-model');
  await click(m, 'Save models');
  assert.equal(alert(m)?.textContent, BAD);
  assert.ok(active() === alert(m), 'the refusal line has the keyboard');
  assert.deepEqual(names(m).map((n) => props(n).value), ['big-model', 'big-model']);
});

test('an unchanged list shows the words with no Undo', async (t) => {
  const m = await screen(t);
  m.net.on(`PUT ${PATH}`, () => answer(null, SAME));
  await click(m, 'Models of Router');
  await click(m, 'Save models');
  assert.ok(m.view().includes(SAME));
  assert.ok(!byText(box(m), 'button', 'Undo'), 'no Undo');
});

test('a failed read offers Try again, which reads again', async (t) => {
  const m = await screen(t);
  let fail = true;
  m.net.on(`GET ${PATH}`, () => (fail ? json(500, { error: 'Something went wrong.' }) : { models: MODELS }));
  await click(m, 'Models of Router');
  assert.match(m.view(), /Something went wrong\./);
  assert.equal(names(m).length, 0);
  fail = false;
  await click(m, 'Try again');
  assert.equal(reads(m, PATH), 2);
  assert.equal(names(m).length, 2);
});

test('another kind of provider has no Models button', async (t) => {
  const m = await screen(t, MODELS, provider({ id: 'claude', kind: 'claude-code', name: 'Claude' }));
  assert.match(m.view(), /Claude/);
  assert.ok(!byText(box(m), 'button', 'Models'), 'no Models button');
});
