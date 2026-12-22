// Add-an-area form: local refusals (empty name, empty files) post nothing and keep what was typed; Advanced mode shows each area's files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const AREAS = [
  { id: 'a1', name: 'login and tokens', globs: ['src/auth/**', 'src/tokens.ts'] },
  { id: 'a2', name: 'database changes', globs: ['db/**'] },
];
const URL = '/api/projects/p1/areas';
const SENTENCE = 'A change is raised one level when it touches a sensitive area.';
const recorded = (note: string, changeId: string | null) => ({ changeId, note: { code: 'x', tech: 'x', plain: note } });
const NAME_ALERT = 'Give the area a name.';
const FILES_ALERT = 'Name at least one file or folder, one per line.';

async function loop(t: TestContext, mode: 'simple' | 'advanced' = 'simple') {
  const areas = AREAS;
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/projects/:project/loop', element: createElement(Fragment, null, createElement(LoopScreen), createElement(ToastHost)) }], { initialEntries: ['/projects/p1/loop'] });
  const m = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: [], choices: { providers: [] } }));
  m.net.on(`GET ${URL}`, () => ({ areas }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }); show(true); });
  await m.settle();
  return m;
}
type M = Awaited<ReturnType<typeof loop>>;
const button = (m: M, label: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && (n.attributes['aria-label'] === label || n.textContent.trim() === label))!;
const type = (n: Node_, value: string) => act(async () => { props(n).onChange({ target: { value }, currentTarget: { value } }); });
const posts = (m: M) => m.net.sent.filter((s) => s.method !== 'GET');
const alertText = (m: M) => find(find(m.box, (f) => f.nodeName === 'FORM' && f.attributes['aria-label'] === 'Add an area') ?? m.box, (n) => n.attributes.role === 'alert')?.textContent.trim();
const fillForm = async (m: M, name: string, files: string) => {
  await press(button(m, 'Add an area'));
  const form = find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === 'Add an area')!;
  await type(find(form, (n) => n.nodeName === 'INPUT')!, name);
  await type(find(form, (n) => n.nodeName === 'TEXTAREA')!, files);
};


test('an empty name shows the alert and sends nothing but the GETs', async (t) => {
  const m = await loop(t);
  await fillForm(m, '', 'deploy/**');
  await press(button(m, 'Add this area'));
  await m.settle();
  assert.equal(alertText(m), NAME_ALERT);
  assert.deepEqual(posts(m), []);
  assert.ok(m.net.sent.every((s) => s.method === 'GET'));
  assert.ok(button(m, 'Add this area'), 'form stays');
});

test('only blank lines in the files field shows its alert, sends nothing and keeps the name', async (t) => {
  const m = await loop(t);
  await fillForm(m, 'deploy scripts', '\n  \n\n');
  await press(button(m, 'Add this area'));
  await m.settle();
  assert.equal(alertText(m), FILES_ALERT);
  assert.deepEqual(posts(m), []);
  assert.ok(button(m, 'Add this area'), 'form stays open');
  assert.ok(find(m.box, (n) => n.nodeName === 'INPUT' && props(n).value === 'deploy scripts'), 'typed name kept');
});

test('after fixing the field the same form posts once and the alert is gone', async (t) => {
  const m = await loop(t);
  m.net.on(`POST ${URL}`, () => recorded('Area added.', 'cN'));
  await fillForm(m, 'deploy scripts', '  ');
  await press(button(m, 'Add this area'));
  await m.settle();
  assert.equal(alertText(m), FILES_ALERT);
  const form = find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === 'Add an area')!;
  await type(find(form, (n) => n.nodeName === 'TEXTAREA')!, 'deploy/**');
  await press(button(m, 'Add this area'));
  await m.settle();
  assert.equal(posts(m).length, 1);
  assert.deepEqual(posts(m)[0], { method: 'POST', path: URL, body: { name: 'deploy scripts', globs: ['deploy/**'] } });
  assert.equal(m.view().includes(FILES_ALERT), false);
  assert.equal(m.view().includes(NAME_ALERT), false);
});

test('Advanced mode shows each area\'s files joined with a comma on its chip', async (t) => {
  const m = await loop(t, 'advanced');
  const v = m.view();
  assert.ok(v.includes('src/auth/**, src/tokens.ts'));
  assert.ok(v.includes('db/**'));
});

test('Simple mode shows no chip text with a path', async (t) => {
  const m = await loop(t, 'simple');
  const items = find(m.box, (n) => n.nodeName === 'LI' && n.textContent.includes('login and tokens'))!;
  assert.ok(items.textContent.includes('login and tokens'));
  const v = m.view();
  for (const a of AREAS) assert.ok(v.includes(a.name));
  assert.equal(/[\/*]/.test(AREAS.map((a) => find(m.box, (n) => n.nodeName === 'LI' && n.textContent.includes(a.name))!.textContent).join(' ')), false);
});
