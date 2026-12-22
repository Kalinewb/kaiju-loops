// "How are its packages installed?" in the "How it is tested" form: it shows with its help, saves with Undo, can be
// emptied, and keeps what was typed after a refusal.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { Fragment, act, useState } from 'react';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { words } from '../shared/words.ts';

const { Checks } = await import('../web/src/screens/loop/Checks.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const URL = '/api/projects/p1/checks';
const LABEL = 'How are its packages installed?';
const HELP = 'Runs with internet, before the work starts and again when a change adds or alters packages. Everything else runs without.';
const BASE = { static: [], full: [], timeout_s: 600 };
const SAID = 'Its packages are installed before the work starts.';

async function page(t: TestContext, stored: object, mode: 'simple' | 'advanced' = 'advanced') {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(Checks, { project: 'p1' }) : null; }
  const m = await mount(t, () => createElement(Fragment, null, createElement(Later), createElement(ToastHost)));
  m.net.on(`GET ${URL}`, () => stored);
  m.net.on('POST /api/undo/cC', () => ({ ok: true, changeId: 'c2' }));
  m.net.on(`PATCH ${URL}`, () => new Response(JSON.stringify(stored), { status: 200, headers: { 'x-change-id': 'cC' } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }); show(true); });
  await m.settle();
  return m;
}
type M = Awaited<ReturnType<typeof page>>;
const button = (m: M, label: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && (n.attributes['aria-label'] === label || n.textContent.trim() === label));
const label = (m: M) => find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent.trim() === LABEL);
const field = (m: M) => find(m.box, (n) => n.nodeName === 'INPUT' && props(n).type === 'text') as Node_;
const type = (n: Node_, value: string) => act(async () => { props(n).onChange({ target: { value }, currentTarget: { value } }); });
const patches = (m: M) => m.net.sent.filter((s) => s.method === 'PATCH').map((s) => s.body);
const open = (m: M) => press(button(m, 'Change how it is tested'));
async function save(m: M) { await press(byText(m.box, 'button', 'Save')); await m.settle(); }

test('the field shows under its label with its help, empty when the project has no command', async (t) => {
  const m = await page(t, BASE);
  assert.equal(m.view().includes(SAID), false);
  await open(m);
  assert.ok(label(m));
  assert.equal(props(field(m)).value, '');
  assert.ok(m.view().includes(HELP));
});

test('a stored command is in the field, Advanced mode lists it and both modes say that its packages are installed', async (t) => {
  const simple = await page(t, { ...BASE, install: 'npm ci' }, 'simple');
  assert.ok(simple.view().includes(SAID));
  assert.equal(simple.view().includes('npm ci'), false);
  const m = await page(t, { ...BASE, install: 'npm ci' });
  assert.ok(m.view().includes(SAID));
  assert.ok(m.view().includes('npm ci'));
  await open(m);
  assert.equal(props(field(m)).value, 'npm ci');
  await save(m);
  assert.deepEqual(patches(m), [], 'nothing changed, nothing sent');
});

test('Save sends only the command and offers Undo', async (t) => {
  const m = await page(t, BASE);
  await open(m);
  await type(field(m), '  npm ci ');
  await save(m);
  assert.deepEqual(patches(m), [{ install: 'npm ci' }]);
  assert.ok(m.view().includes('How it is tested is saved.'));
  await press(byText(m.box, 'button', 'Undo'));
  await m.settle();
  assert.ok(m.net.sent.some((s) => s.method === 'POST' && s.path === '/api/undo/cC'));
});

test('emptying the field takes the command away', async (t) => {
  const m = await page(t, { ...BASE, install: 'npm ci' });
  await open(m);
  await type(field(m), '');
  await save(m);
  assert.deepEqual(patches(m), [{ install: '' }]);
});

test('a refusal keeps what was typed and shows the server\'s words', async (t) => {
  const m = await page(t, BASE);
  const why = words('install_bad').plain;
  m.net.on(`PATCH ${URL}`, () => json(400, { error: why }));
  await open(m);
  const long = 'x'.repeat(301);
  await type(field(m), long);
  await save(m);
  assert.equal(find(m.box, (n) => n.attributes.role === 'alert')?.textContent.trim(), why);
  assert.equal(props(field(m)).value, long);
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
});
