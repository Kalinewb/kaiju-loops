// "What waits for your OK" on the Loop page: three choices that save at once, with Undo; a refusal shows the stored value.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { Fragment, act, useState } from 'react';
import { byText, createElement, find, json, mount, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { Approvals } = await import('../web/src/screens/loop/Approvals.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const URL = '/api/projects/p1/approvals';
const EMPTY = 'Nothing waits for you. Changes merge on their own after their tests and review.';

/** Mounts the section with the fake server's answers in place before it first reads. */
async function page(t: TestContext, stored: string[]) {
  let now = stored;
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(Approvals, { project: 'p1' }) : null; }
  const m = await mount(t, () => createElement(Fragment, null, createElement(Later), createElement(ToastHost)));
  m.net.on(`GET ${URL}`, () => ({ approvals: now }));
  m.net.on(`PATCH ${URL}`, (body: { approvals: string[] }) => { now = body.approvals; return new Response(JSON.stringify({ approvals: now }), { status: 200, headers: { 'x-change-id': 'cA' } }); });
  m.net.on('POST /api/undo/cA', () => ({ ok: true, changeId: 'c2' }));
  await act(async () => show(true));
  await m.settle();
  return m;
}
type M = Awaited<ReturnType<typeof page>>;
const label = (m: M, text: string) => find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent.trim() === text)!;
const input = (m: M, text: string) => find(label(m, text), (n) => n.nodeName === 'INPUT') as Node_;
const checked = (m: M, text: string) => props(input(m, text)).checked as boolean;
const patches = (m: M) => m.net.sent.filter((s) => s.method === 'PATCH');
/** A click on a box: React's onChange sees the new state of the box. */
const tick = async (m: M, text: string, on: boolean) => {
  const n = input(m, text);
  await act(async () => { props(n).onChange({ target: { checked: on }, currentTarget: { checked: on } }); });
  await m.settle();
};

test('with high_risk stored, only High-risk changes is checked', async (t) => {
  const m = await page(t, ['high_risk']);
  assert.ok(m.view().includes('What waits for your OK'));
  assert.ok(m.view().includes('A change that waits is in Needs you until you say "Merge it".'));
  assert.equal(checked(m, 'Every change'), false);
  assert.equal(checked(m, 'High-risk changes'), true);
  assert.equal(checked(m, 'Changes in a sensitive area'), false);
  assert.equal(m.view().includes(EMPTY), false);
});

test('ticking Every change sends the whole list and offers Undo', async (t) => {
  const m = await page(t, ['high_risk']);
  await tick(m, 'Every change', true);
  assert.deepEqual(patches(m).map((s) => [s.path, s.body]), [[URL, { approvals: ['every_change', 'high_risk'] }]]);
  assert.ok(m.view().includes('Changed what waits for your OK.'));
  assert.ok(byText(m.box, 'button', 'Undo'));
  assert.equal(checked(m, 'Every change'), true);
});

test('unticking the only box sends an empty list and the Nothing waits line shows', async (t) => {
  const m = await page(t, ['high_risk']);
  await tick(m, 'High-risk changes', false);
  assert.deepEqual(patches(m).map((s) => s.body), [{ approvals: [] }]);
  assert.ok(m.view().includes(EMPTY));
  assert.equal(checked(m, 'High-risk changes'), false);
});

test('a refusal shows its message and leaves the boxes as stored', async (t) => {
  const m = await page(t, ['high_risk']);
  const why = 'That choice is not one VibMngr knows. Nothing was changed.';
  m.net.on(`PATCH ${URL}`, () => json(400, { error: why }));
  await tick(m, 'Every change', true);
  assert.ok(m.view().includes(why));
  assert.equal(checked(m, 'Every change'), false);
  assert.equal(checked(m, 'High-risk changes'), true);
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
});

test('each checkbox label is at least 44 px tall', async (t) => {
  const m = await page(t, []);
  for (const text of ['Every change', 'High-risk changes', 'Changes in a sensitive area']) {
    assert.ok(label(m, text).attributes.class?.includes('min-h-target'), text);
  }
  assert.ok(m.view().includes(EMPTY));
});

test('two quick ticks both reach the server: the second change is built on the first', async (t) => {
  const m = await page(t, ['high_risk']);
  const every = input(m, 'Every change');
  const sensitive = input(m, 'Changes in a sensitive area');
  await act(async () => {
    props(every).onChange({ target: { checked: true }, currentTarget: { checked: true } });
    props(sensitive).onChange({ target: { checked: true }, currentTarget: { checked: true } });
  });
  await m.settle();
  const sent = patches(m);
  assert.deepEqual(sent[sent.length - 1]!.body, { approvals: ['every_change', 'high_risk', 'sensitive_area'] });
  assert.equal(checked(m, 'Every change'), true);
  assert.equal(checked(m, 'High-risk changes'), true);
  assert.equal(checked(m, 'Changes in a sensitive area'), true);
});
