// "What waits for your OK": a tick shows at once and "Saving…" shows while the change is on its way; a refusal shows the stored list.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { Fragment, act, useState } from 'react';
import { createElement, find, json, mount, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { Approvals } = await import('../web/src/screens/loop/Approvals.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const URL = '/api/projects/p1/approvals';
const SAVING = 'Saving…';

async function page(t: TestContext, stored: string[]) {
  let now = stored;
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(Approvals, { project: 'p1' }) : null; }
  const m = await mount(t, () => createElement(Fragment, null, createElement(Later), createElement(ToastHost)));
  m.net.on(`GET ${URL}`, () => ({ approvals: now }));
  const waiting: ((r: Response) => void)[] = [];
  m.net.on(`PATCH ${URL}`, () => new Promise<Response>((r) => { waiting.push(r); }));
  await act(async () => show(true));
  await m.settle();
  const release = async (r: Response, after?: () => void) => { after?.(); await act(async () => { waiting.shift()!(r); }); await m.settle(); };
  return { m, release, set: (v: string[]) => { now = v; } };
}
type M = Awaited<ReturnType<typeof page>>['m'];
const input = (m: M, text: string) => find(find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent.trim() === text)!, (n) => n.nodeName === 'INPUT') as Node_;
const checked = (m: M, text: string) => props(input(m, text)).checked as boolean;
const tick = async (m: M, text: string, on: boolean) => {
  const n = input(m, text);
  // The PATCH is held on purpose, so the screen cannot be settled: give it a moment to draw instead.
  await act(async () => { props(n).onChange({ target: { checked: on }, currentTarget: { checked: on } }); await new Promise((r) => setTimeout(r, 30)); });
};
const statuses = (m: M) => (m.view().match(/Saving…/g) ?? []).length;

test('a tick checks the box at once and Saving… shows while the PATCH is held', async (t) => {
  const { m } = await page(t, ['high_risk']);
  await tick(m, 'Every change', true);
  assert.equal(checked(m, 'Every change'), true);
  assert.equal(checked(m, 'High-risk changes'), true);
  assert.equal(statuses(m), 1);
  assert.ok(find(m.box, (n) => props(n).role === 'status' && n.textContent.trim() === SAVING));
});

test('when the save comes back and the answer is read again, Saving… goes and both boxes stay checked', async (t) => {
  const { m, release, set } = await page(t, ['high_risk']);
  await tick(m, 'Every change', true);
  await release(new Response(JSON.stringify({ approvals: ['every_change', 'high_risk'] }), { status: 200, headers: { 'x-change-id': 'cA' } }), () => set(['every_change', 'high_risk']));
  assert.equal(statuses(m), 0);
  assert.equal(checked(m, 'Every change'), true);
  assert.equal(checked(m, 'High-risk changes'), true);
});

test('a refusal shows its message, Saving… goes and the boxes show the stored list', async (t) => {
  const { m, release } = await page(t, ['high_risk']);
  await tick(m, 'Every change', true);
  assert.equal(checked(m, 'Every change'), true);
  const why = 'That choice is not one VibMngr knows. Nothing was changed.';
  await release(json(400, { error: why }));
  assert.ok(m.view().includes(why));
  assert.equal(statuses(m), 0);
  assert.equal(checked(m, 'Every change'), false);
  assert.equal(checked(m, 'High-risk changes'), true);
});

test('with nothing pending there is no Saving… text', async (t) => {
  const { m } = await page(t, ['high_risk']);
  assert.equal(statuses(m), 0);
});
