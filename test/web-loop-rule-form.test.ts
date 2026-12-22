// "Add a rule" and "Edit" on the Loop page: one form under the list, saved with Undo, a refusal keeps what was typed.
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

const RULES = [
  { id: 'r1', sort: 1, match: { area: 'database' }, personId: 'p-eng', person: 'Engineer', tier: 'strong', thenPersonId: 'p-rev', thenPerson: 'Reviewer',
    labelPlain: 'Database changes → Engineer on Stronger', labelTech: 'area:database → strong' },
  { id: 'r2', sort: 2, match: { failedMin: 2 }, personId: 'p-eng', person: 'Engineer', tier: 'standard', thenPersonId: null, thenPerson: null,
    labelPlain: 'A task that failed twice → Engineer', labelTech: 'failed>=2' },
];
const PEOPLE = [{ id: 'p-eng', name: 'Engineer' }, { id: 'p-rev', name: 'Reviewer' }];
const URL = '/api/projects/p1/rules';
const recorded = (note: string, changeId: string | null) => ({ changeId, note: { code: 'x', tech: 'x', plain: note } });

async function loop(t: TestContext, mode: 'simple' | 'advanced' = 'simple') {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/projects/:project/loop', element: createElement(Fragment, null, createElement(LoopScreen), createElement(ToastHost)) }], { initialEntries: ['/projects/p1/loop'] });
  const m = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [{ id: 'a1', name: 'database', globs: ['db/**'] }] }));
  m.net.on(`GET ${URL}`, () => ({ rules: RULES }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: PEOPLE, choices: { providers: [] } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }); show(true); });
  await m.settle();
  return m;
}
type M = Awaited<ReturnType<typeof loop>>;
const button = (m: M, label: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && (n.attributes['aria-label'] === label || n.textContent.trim() === label))!;
const form = (m: M, name: string) => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === name)!;
const labelled = (f: Node_, label: string) => {
  const l = find(f, (n) => n.nodeName === 'LABEL' && n.textContent.trim() === label)!;
  return find(f, (n) => n.attributes.id !== undefined && n.attributes.id === l.attributes.for)!;
};
const set = (n: Node_, value: string) => act(async () => { props(n).onChange({ target: { value }, currentTarget: { value } }); });
const posts = (m: M) => m.net.sent.filter((s) => s.method !== 'GET');

test('Add a rule opens the form under the list with Everything else chosen; no dialog', async (t) => {
  const m = await loop(t);
  assert.equal(form(m, 'Add a rule'), undefined);
  await press(button(m, 'Add a rule'));
  const f = form(m, 'Add a rule');
  assert.ok(f);
  assert.equal(props(labelled(f, 'When')).value, 'all');
  assert.equal(dialogs(m.box).length, 0);
  assert.ok(m.view().indexOf('Everything else → the next free') < m.view().indexOf('Give it to'), 'under the list');
  assert.equal(find(f, (n) => n.nodeName === 'LABEL' && n.textContent.trim() === 'Then'), undefined, 'Then is behind More choices');
  await press(byText(f, 'button', 'More choices'));
  assert.ok(find(form(m, 'Add a rule'), (n) => n.nodeName === 'LABEL' && n.textContent.trim() === 'Then'));
});

test('saving a new rule posts once and offers Undo with the server note', async (t) => {
  const m = await loop(t);
  m.net.on(`POST ${URL}`, () => recorded('Rule added at the end of the list.', 'cR'));
  m.net.on('POST /api/undo/cR', () => ({ ok: true, changeId: 'c2' }));
  await press(button(m, 'Add a rule'));
  const f = form(m, 'Add a rule');
  await set(labelled(f, 'When'), 'words');
  await set(labelled(form(m, 'Add a rule'), 'Words'), 'login, token');
  await set(labelled(form(m, 'Add a rule'), 'Give it to'), 'p-eng');
  await press(byText(form(m, 'Add a rule'), 'button', 'Add this rule'));
  await m.settle();
  assert.equal(posts(m).length, 1);
  const sent = posts(m)[0];
  assert.equal(sent.path, URL);
  assert.deepEqual(sent.body.match, { words: ['login', 'token'] });
  assert.equal(sent.body.personId, 'p-eng');
  assert.equal(sent.body.tier, 'standard');
  assert.equal(sent.body.thenPersonId, null);
  assert.ok(sent.body.labelPlain && sent.body.labelTech);
  assert.ok(m.view().includes('Rule added at the end of the list.'));
  assert.equal(form(m, 'Add a rule'), undefined, 'the form closes');
  assert.ok(m.net.sent.filter((s) => s.method === 'GET' && s.path === URL).length >= 2, 'the rules are read again');
  await press(byText(m.box, 'button', 'Undo'));
  await m.settle();
  assert.ok(m.net.sent.some((s) => s.path === '/api/undo/cR'));
});

test('Edit opens the form filled with the rule and saving patches only what changed', async (t) => {
  const m = await loop(t);
  m.net.on('PATCH /api/rules/r1', () => recorded('Rule changed.', 'cP'));
  await press(button(m, `Edit: ${RULES[0].labelPlain}`));
  const f = form(m, 'Edit a rule');
  assert.equal(props(labelled(f, 'When')).value, 'area');
  assert.equal(props(labelled(f, 'Which area')).value, 'database');
  assert.equal(props(labelled(f, 'Give it to')).value, 'p-eng');
  assert.equal(props(labelled(f, 'On')).value, 'strong');
  assert.equal(props(labelled(f, 'Then')).value, 'p-rev', 'Then is open because the rule has one');
  await set(labelled(f, 'On'), 'standard');
  await press(byText(form(m, 'Edit a rule'), 'button', 'Save this rule'));
  await m.settle();
  assert.equal(posts(m).length, 1);
  assert.equal(posts(m)[0].method, 'PATCH');
  assert.equal(posts(m)[0].path, '/api/rules/r1');
  const body = posts(m)[0].body;
  assert.equal(body.tier, 'standard');
  assert.deepEqual(Object.keys(body).sort(), ['labelPlain', 'labelTech', 'tier']);
  assert.ok(m.view().includes('Rule changed.'));
  assert.ok(byText(m.box, 'button', 'Undo'));
});

test('a 400 shows the server sentence beside the form and keeps the typed values', async (t) => {
  const m = await loop(t);
  const why = 'That person does not work on this project. Choose someone from this project. Nothing was changed.';
  m.net.on(`POST ${URL}`, () => json(400, { error: why }));
  await press(button(m, 'Add a rule'));
  await set(labelled(form(m, 'Add a rule'), 'When'), 'failed');
  await set(labelled(form(m, 'Add a rule'), 'How many times'), '4');
  await set(labelled(form(m, 'Add a rule'), 'Give it to'), 'p-rev');
  await press(byText(form(m, 'Add a rule'), 'button', 'Add this rule'));
  await m.settle();
  assert.ok(find(form(m, 'Add a rule'), (n) => n.attributes.role === 'alert' && n.textContent.includes(why)), 'beside the form');
  assert.equal(props(labelled(form(m, 'Add a rule'), 'How many times')).value, '4');
  assert.equal(props(labelled(form(m, 'Add a rule'), 'Give it to')).value, 'p-rev');
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
});

test('a missing person is told in plain words and nothing is sent', async (t) => {
  const m = await loop(t);
  await press(button(m, 'Add a rule'));
  await press(byText(form(m, 'Add a rule'), 'button', 'Add this rule'));
  await m.settle();
  assert.ok(form(m, 'Add a rule').textContent.includes('Choose who gets the task.'));
  assert.equal(posts(m).length, 0);
});

test('Simple mode shows no ids or technical labels in the form', async (t) => {
  const m = await loop(t);
  await press(button(m, `Edit: ${RULES[0].labelPlain}`));
  const v = form(m, 'Edit a rule').textContent;
  for (const bad of ['p-eng', 'p-rev', 'r1', 'area:database', 'failedMin', 'personId', 'tier']) assert.equal(v.includes(bad), false, bad);
  assert.equal(m.view().includes('area:database'), false);
});

test('every control in the form is a real button, select or labelled input of at least 44 px', async (t) => {
  const m = await loop(t);
  await press(button(m, 'Add a rule'));
  await set(labelled(form(m, 'Add a rule'), 'When'), 'words');
  const f = form(m, 'Add a rule');
  const controls = (f.all() as Node_[]).filter((n) => ['BUTTON', 'SELECT', 'INPUT', 'TEXTAREA', 'A'].includes(n.nodeName) || n.attributes.onclick !== undefined || n.attributes.role === 'button');
  assert.ok(controls.length >= 5);
  for (const c of controls) {
    if (c.nodeName === 'BUTTON') assert.ok(c.attributes.class?.includes('min-h-target'), c.textContent);
    else assert.ok(c.attributes.class?.includes('min-h-target') && c.attributes.id && find(f, (n) => n.nodeName === 'LABEL' && n.attributes.for === c.attributes.id), c.nodeName);
  }
  assert.equal((f.all() as Node_[]).some((n) => n.nodeName === 'DIV' && props(n)?.onClick), false, 'no clickable divs');
});
