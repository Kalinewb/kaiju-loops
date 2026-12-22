// The Loop page draws "Who gets what" from the server, and Move and Remove act at once and offer Undo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, find, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { Rules } = await import('../web/src/screens/loop/Rules.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const RULES = [
  { id: 'r1', sort: 1, labelPlain: 'Database changes → Engineer on Opus', labelTech: 'area:db → opus' },
  { id: 'r2', sort: 2, labelPlain: 'A task that failed twice → Engineer on Opus', labelTech: 'failed>=2 → opus' },
  { id: 'r3', sort: 3, labelPlain: 'Wording and spacing → Engineer on Haiku', labelTech: 'kind:copy → haiku' },
];
const URL = '/api/projects/p1/rules';
const FALLBACK = 'Everything else → the next free engineer on Sonnet';
const recorded = (note: string, changeId: string | null) => ({ changeId, note: { code: 'x', tech: 'x', plain: note } });

async function loop(t: TestContext, rules = RULES) {
  // The screen is drawn after the fake server has its answer, so its first read is the one under test.
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/projects/:project/loop', element: createElement(Fragment, null, createElement(LoopScreen), createElement(ToastHost)) }], { initialEntries: ['/projects/p1/loop'] });
  const m = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on(`GET ${URL}`, () => ({ rules }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: [], choices: { providers: [] } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }); show(true); });
  await m.settle();
  const button = (label: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label)!;
  return { ...m, button };
}
const posts = (m: { net: { sent: { method: string; path: string; body: unknown }[] } }) => m.net.sent.filter((s) => s.method !== 'GET');

test('the rows come from the server in its order, then the fallback', async (t) => {
  const m = await loop(t);
  const v = m.view();
  const at = RULES.map((r) => v.indexOf(r.labelPlain));
  assert.ok(at.every((x) => x >= 0) && at[0] < at[1] && at[1] < at[2], 'in order');
  assert.ok(v.indexOf(FALLBACK) > at[2]);
  assert.equal(v.includes(RULES[0].labelTech), false);
  assert.ok(m.net.sent.some((s) => s.method === 'GET' && s.path === URL));
});

test('Move down sends the next place counted from 1 and offers Undo; Undo posts the change', async (t) => {
  const m = await loop(t);
  m.net.on('POST /api/rules/r1/move', () => recorded('Rule moved to place 2.', 'cM'));
  m.net.on('POST /api/undo/cM', () => ({ ok: true, changeId: 'c2' }));
  await press(m.button(`Move down: ${RULES[0].labelPlain}`));
  await m.settle();
  assert.deepEqual(posts(m)[0], { method: 'POST', path: '/api/rules/r1/move', body: { to: 2 } });
  assert.ok(m.view().includes('Rule moved to place 2.'));
  await press(byText(m.box, 'button', 'Undo'));
  await m.settle();
  assert.ok(m.net.sent.some((s) => s.method === 'POST' && s.path === '/api/undo/cM'));
});

test('Remove sends DELETE at once with no dialog and offers Undo', async (t) => {
  const m = await loop(t);
  m.net.on('DELETE /api/rules/r2', () => recorded('Rule removed.', 'cD'));
  m.net.on('POST /api/undo/cD', () => ({ ok: true, changeId: 'c3' }));
  await press(m.button(`Remove: ${RULES[1].labelPlain}`));
  await m.settle();
  assert.equal(dialogs(m.box).length, 0);
  assert.ok(m.net.sent.some((s) => s.method === 'DELETE' && s.path === '/api/rules/r2'));
  assert.ok(m.view().includes('Rule removed.'));
  await press(byText(m.box, 'button', 'Undo'));
  await m.settle();
  assert.ok(m.net.sent.some((s) => s.path === '/api/undo/cD'));
});

test('a failed move says why and leaves the list as it was', async (t) => {
  const m = await loop(t);
  const why = 'This rule is not there any more. Nothing was changed.';
  m.net.on('POST /api/rules/r1/move', () => new Response(JSON.stringify({ error: why }), { status: 404 }));
  await press(m.button(`Move down: ${RULES[0].labelPlain}`));
  await m.settle();
  assert.ok(m.view().includes(why));
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
  const v = m.view();
  assert.ok(v.indexOf(RULES[0].labelPlain) < v.indexOf(RULES[1].labelPlain));
});

test('the Loop page draws Add a rule and an Edit button for each rule; the list alone draws them when given handlers', async (t) => {
  const page = await loop(t);
  assert.ok(page.view().includes('Add a rule'));
  for (const r of RULES) assert.ok(page.button(`Edit: ${r.labelPlain}`));
  const noop = () => {};
  const m = await mount(t, () => createElement(Rules, { rows: RULES, onRemove: noop, onMove: noop, onEdit: noop, onAdd: noop }), { me: null });
  assert.ok(m.view().includes('Add a rule'));
  assert.ok(find(m.box, (n: Node_) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === `Edit: ${RULES[0].labelPlain}`));
});

test('with no rules only the fallback line shows', async (t) => {
  const m = await loop(t, []);
  assert.ok(m.view().includes(FALLBACK));
  assert.equal(m.view().split(FALLBACK).length, 2);
});

test('a move that changes nothing says so and offers no Undo', async (t) => {
  const m = await loop(t);
  const note = 'That rule is already in that place.';
  m.net.on('POST /api/rules/r1/move', () => recorded(note, null));
  const before = m.view().slice(m.view().indexOf(RULES[0].labelPlain), m.view().indexOf(FALLBACK));
  await press(m.button(`Move down: ${RULES[0].labelPlain}`));
  await m.settle();
  assert.ok(posts(m).some((s) => s.path === '/api/rules/r1/move'));
  assert.ok(m.view().includes(note));
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
  assert.equal(m.net.sent.some((s) => s.path.startsWith('/api/undo/')), false);
  const v = m.view();
  assert.equal(v.slice(v.indexOf(RULES[0].labelPlain), v.indexOf(FALLBACK)), before);
});

test('Remove that records nothing offers no Undo', async (t) => {
  const m = await loop(t);
  const note = 'That rule is already gone.';
  m.net.on('DELETE /api/rules/r2', () => recorded(note, null));
  const before = m.view().slice(m.view().indexOf(RULES[0].labelPlain), m.view().indexOf(FALLBACK));
  await press(m.button(`Remove: ${RULES[1].labelPlain}`));
  await m.settle();
  assert.ok(m.net.sent.some((s) => s.method === 'DELETE' && s.path === '/api/rules/r2'));
  assert.ok(m.view().includes(note));
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
  assert.equal(m.net.sent.some((s) => s.path.startsWith('/api/undo/')), false);
  const v = m.view();
  assert.equal(v.slice(v.indexOf(RULES[0].labelPlain), v.indexOf(FALLBACK)), before);
});
