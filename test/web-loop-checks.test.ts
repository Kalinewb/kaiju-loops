// "How it is tested" on the Loop page: the summary in both modes; in Advanced the commands and an inline Change form that saves with Undo.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { Fragment, act, useState } from 'react';
import { byText, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { Checks } = await import('../web/src/screens/loop/Checks.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const URL = '/api/projects/p1/checks';
const STORED = { static: [{ cmd: 'npm run lint', expect: 'exit0' }], full: [{ cmd: 'npm test', expect: 'contains:passed' }, { cmd: 'npm run build', expect: 'exit0' }], timeout_s: 1200 };
const BAD = 'The time limit must be a whole number of minutes from 1 to 360. Nothing was changed.';

async function page(t: TestContext, mode: 'simple' | 'advanced') {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(Checks, { project: 'p1' }) : null; }
  const m = await mount(t, () => createElement(Fragment, null, createElement(Later), createElement(ToastHost)));
  m.net.on(`GET ${URL}`, () => STORED);
  m.net.on('POST /api/undo/cC', () => ({ ok: true, changeId: 'c2' }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }); show(true); });
  await m.settle();
  return m;
}
type M = Awaited<ReturnType<typeof page>>;
const button = (m: M, label: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && (n.attributes['aria-label'] === label || n.textContent.trim() === label));
const area = (m: M, i: number) => (m.box.all() as Node_[]).filter((n) => n.nodeName === 'TEXTAREA')[i]!;
const minutes = (m: M) => find(m.box, (n) => n.nodeName === 'INPUT')!;
const type = (n: Node_, value: string) => act(async () => { props(n).onChange({ target: { value }, currentTarget: { value } }); });
const patches = (m: M) => m.net.sent.filter((s) => s.method === 'PATCH');
const alertText = (m: M) => find(m.box, (n) => n.attributes.role === 'alert')?.textContent.trim();
async function openForm(m: M) { await press(button(m, 'Change how it is tested')); }

test('Simple mode shows the summary lines and no command and no Change', async (t) => {
  const m = await page(t, 'simple');
  const v = m.view();
  assert.ok(v.includes('How it is tested'));
  assert.ok(v.includes('Quick checks on every change: 1.'));
  assert.ok(v.includes('Whole-project checks before changes merge together: 2.'));
  assert.ok(v.includes('A test run stops after 20 minutes.'));
  assert.ok(v.includes("Each task's own checks run too."));
  assert.equal(v.includes('npm run lint'), false);
  assert.equal(button(m, 'Change how it is tested'), undefined);
});

test('Advanced mode lists the commands', async (t) => {
  const m = await page(t, 'advanced');
  const v = m.view();
  for (const c of ['npm run lint', 'npm test', 'npm run build']) assert.ok(v.includes(c), c);
  assert.ok(button(m, 'Change how it is tested'));
});

test('Change opens the form with the stored values and no dialog', async (t) => {
  const m = await page(t, 'advanced');
  await openForm(m);
  assert.equal(props(area(m, 0)).value, 'npm run lint');
  assert.equal(props(area(m, 1)).value, 'npm test\nnpm run build');
  assert.equal(props(minutes(m)).value, '20');
  assert.equal(dialogs(m.box).length, 0);
  assert.ok(byText(m.box, 'button', 'Save') && byText(m.box, 'button', 'Cancel'));
});

test('Save sends only what changed, keeps a stored expect, offers Undo and Undo posts', async (t) => {
  const m = await page(t, 'advanced');
  m.net.on(`PATCH ${URL}`, () => new Response(JSON.stringify(STORED), { status: 200, headers: { 'x-change-id': 'cC' } }));
  await openForm(m);
  await type(area(m, 1), '  npm test \n\nnpm run build\nnpm run e2e\n');
  await type(minutes(m), '5');
  await press(byText(m.box, 'button', 'Save'));
  await m.settle();
  assert.deepEqual(patches(m).map((s) => s.body), [{
    full: [{ cmd: 'npm test', expect: 'contains:passed' }, { cmd: 'npm run build', expect: 'exit0' }, { cmd: 'npm run e2e', expect: 'exit0' }],
    timeout_s: 300,
  }]);
  assert.ok(m.view().includes('How it is tested is saved.'));
  assert.equal(find(m.box, (n) => n.nodeName === 'FORM'), undefined);
  await press(byText(m.box, 'button', 'Undo'));
  await m.settle();
  assert.ok(m.net.sent.some((s) => s.method === 'POST' && s.path === '/api/undo/cC'));
});

test('Save with nothing changed closes the form and sends nothing', async (t) => {
  const m = await page(t, 'advanced');
  await openForm(m);
  await press(byText(m.box, 'button', 'Save'));
  await m.settle();
  assert.deepEqual(patches(m), []);
  assert.ok(m.view().includes('Nothing was changed.'));
  assert.equal(find(m.box, (n) => n.nodeName === 'FORM'), undefined);
});

test('minutes that are not a whole number from 1 to 360 send nothing and show the sentence', async (t) => {
  const m = await page(t, 'advanced');
  await openForm(m);
  for (const bad of ['0', '361', '2.5', '', 'abc']) {
    await type(minutes(m), bad);
    await press(byText(m.box, 'button', 'Save'));
    await m.settle();
    assert.equal(alertText(m), BAD, bad);
  }
  assert.deepEqual(patches(m), []);
  assert.ok(find(m.box, (n) => n.nodeName === 'FORM'));
});

test('a refusal keeps the form and what was typed and shows the server\'s words', async (t) => {
  const m = await page(t, 'advanced');
  const why = 'Those checks are not in a form VibMngr can run. Nothing was changed.';
  m.net.on(`PATCH ${URL}`, () => json(400, { error: why }));
  await openForm(m);
  await type(area(m, 0), 'npm run lint\nnpm run types');
  await press(byText(m.box, 'button', 'Save'));
  await m.settle();
  assert.equal(alertText(m), why);
  assert.equal(props(area(m, 0)).value, 'npm run lint\nnpm run types');
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
});
