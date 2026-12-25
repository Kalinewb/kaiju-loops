// Add-an-area form: local refusals (empty name, empty files) post nothing and keep what was typed; Advanced mode shows each area's files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { find, press, props } from './helpers/web-harness.ts';
import { AREAS, URL, button, fillForm, checks, posts, type, type M } from './helpers/web-loop.ts';

const recorded = (note: string, changeId: string | null) => ({ changeId, note: { code: 'x', tech: 'x', plain: note } });
const NAME_ALERT = 'Give the area a name.';
const FILES_ALERT = 'Name at least one file or folder, one per line.';

const alertText = (m: M) => find(find(m.box, (f) => f.nodeName === 'FORM' && f.attributes['aria-label'] === 'Add an area') ?? m.box, (n) => n.attributes.role === 'alert')?.textContent.trim();

test('an empty name shows the alert and sends nothing but the GETs', async (t) => {
  const m = await checks(t);
  await fillForm(m, '', 'deploy/**');
  await press(button(m, 'Add this area'));
  await m.settle();
  assert.equal(alertText(m), NAME_ALERT);
  assert.deepEqual(posts(m), []);
  assert.ok(m.net.sent.every((s) => s.method === 'GET'));
  assert.ok(button(m, 'Add this area'), 'form stays');
});

test('only blank lines in the files field shows its alert, sends nothing and keeps the name', async (t) => {
  const m = await checks(t);
  await fillForm(m, 'deploy scripts', '\n  \n\n');
  await press(button(m, 'Add this area'));
  await m.settle();
  assert.equal(alertText(m), FILES_ALERT);
  assert.deepEqual(posts(m), []);
  assert.ok(button(m, 'Add this area'), 'form stays open');
  assert.ok(find(m.box, (n) => n.nodeName === 'INPUT' && props(n).value === 'deploy scripts'), 'typed name kept');
});

test('after fixing the field the same form posts once and the alert is gone', async (t) => {
  const m = await checks(t);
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
  const m = await checks(t, AREAS, 'advanced');
  const v = m.view();
  assert.ok(v.includes('src/auth/**, src/tokens.ts'));
  assert.ok(v.includes('db/**'));
});

test('Simple mode shows no chip text with a path', async (t) => {
  const m = await checks(t);
  const items = find(m.box, (n) => n.nodeName === 'LI' && n.textContent.includes('login and tokens'))!;
  assert.ok(items.textContent.includes('login and tokens'));
  const v = m.view();
  for (const a of AREAS) assert.ok(v.includes(a.name));
  assert.equal(/[\/*]/.test(AREAS.map((a) => find(m.box, (n) => n.nodeName === 'LI' && n.textContent.includes(a.name))!.textContent).join(' ')), false);
});

test('while the POST is pending the Add button is disabled; after the answer it is gone with the form', async (t) => {
  const m = await checks(t);
  let answer: (v: unknown) => void = () => {};
  const pending = new Promise((r) => { answer = r; });
  m.net.on(`POST ${URL}`, () => pending);
  await fillForm(m, 'deploy scripts', 'deploy/**');
  await press(button(m, 'Add this area'));
  const b = button(m, 'Add this area');
  assert.ok(b, 'form still there');
  assert.ok(props(b).disabled === true || 'disabled' in b.attributes, 'disabled while pending');
  await act(async () => { answer(recorded('Area added.', 'cN')); });
  await m.settle();
  assert.equal(button(m, 'Add this area'), undefined, 'form gone');
});

test("pressing 'Close' removes the form and sends nothing but GETs", async (t) => {
  const m = await checks(t);
  await press(button(m, 'Add an area'));
  assert.ok(button(m, 'Add this area'));
  await press(button(m, 'Close'));
  await m.settle();
  assert.equal(button(m, 'Add this area'), undefined);
  assert.ok(m.net.sent.every((s) => s.method === 'GET'));
});
