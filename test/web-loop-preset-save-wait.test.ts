// "Save preset" and "Remove" while the server has not answered: a line says what is under way, the buttons are off but
// keep the keyboard, and a second press sends nothing. After the answer the keyboard goes where the work ended.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const preset = (id: string, name: string) => ({ id, name, line: '', people: '', usedBy: [] });
const done = { id: 'new', changeId: 'c1', note: { code: 'preset_saved', tech: 't', plain: 'Done.' } };

async function loop(t: TestContext, presets: ReturnType<typeof preset>[] = []) {
  const router = createMemoryRouter([{ path: '/projects/:project/loop', element: createElement(Fragment, null, createElement(LoopScreen), createElement(ToastHost)) }], { initialEntries: ['/projects/p1/loop'] });
  let show: () => void = () => {};
  const { useState } = await import('react');
  function Later() { const [on, set] = useState(false); show = () => set(true); return on ? createElement(RouterProvider, { router }) : null; }
  const m = await mount(t, () => createElement(Later));
  m.net.on('GET /api/presets', () => ({ presets }));
  await act(async () => show());
  await m.settle();
  return m;
}
type M = Awaited<ReturnType<typeof loop>>;

/** Holds the server's answer to `key` back until the returned function is called. */
function held(m: M, key: string, answerWith: () => Response) {
  let answer: () => void = () => {};
  m.net.on(key, () => new Promise<Response>((ok) => { answer = () => ok(answerWith()); }) as unknown as Response);
  return () => act(async () => answer());
}

const status = (box: Node_, line: string) => find(box, (n) => n.attributes.role === 'status' && n.textContent === line);
const focused = (m: M) => (m.box.ownerDocument as any).activeElement as Node_;
const sent = (m: M, method: string) => m.net.sent.filter((s) => s.method === method && s.path.startsWith('/api/') && s.path.includes('presets'));
// The settler never returns while an answer is held back, so a short fixed turn is waited instead.
const turn = () => act(async () => { await new Promise((ok) => setTimeout(ok, 30)); });

function assertOff(button: Node_, line: Node_) {
  assert.equal(button.attributes['aria-disabled'], 'true');
  assert.equal(button.attributes['aria-describedby'], line.attributes.id, 'the line is why it is off');
  assert.ok(!('disabled' in button.attributes) && !props(button).disabled, 'not disabled, which would drop the keyboard');
}
function assertOn(button: Node_) {
  assert.equal(button.attributes['aria-disabled'], undefined);
  assert.equal(button.attributes['aria-describedby'], undefined);
}

const opener = (m: M) => byText(m.box, 'button', 'Save this setup as my preset');
const save = (m: M) => byText(m.box, 'button', 'Save preset')!;
const cancel = (m: M) => byText(m.box, 'button', 'Cancel')!;
const form = (m: M) => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === 'Save this setup as my preset');

async function saving(t: TestContext, answerWith: () => Response) {
  const m = await loop(t);
  const answer = held(m, 'POST /api/projects/p1/presets', answerWith);
  await press(opener(m));
  const name = find(form(m)!, (n) => n.nodeName === 'INPUT')!;
  await act(async () => { props(name).onChange({ target: { value: 'Mine' } }); });
  assert.ok(!status(m.box, 'Saving…'));
  await press(save(m));
  await turn();
  const line = status(m.box, 'Saving…')!;
  assert.ok(line, 'the line is on the page');
  assertOff(save(m), line);
  assertOff(cancel(m), line);
  assert.ok(focused(m) === save(m), 'the keyboard stays on the pressed button');
  return { m, answer };
}

test('while a preset is saved both buttons are off and send nothing; then the keyboard is on the opener', async (t) => {
  const { m, answer } = await saving(t, () => json(201, done));
  await press(save(m));
  await act(async () => { props(form(m)!).onSubmit({ preventDefault() {} }); });
  await press(cancel(m));
  await turn();
  assert.equal(sent(m, 'POST').length, 1, 'only one request');
  assert.ok(form(m), 'the form is still open');

  await answer();
  await m.settle();
  assert.ok(!status(m.box, 'Saving…'), 'the line is gone');
  assert.ok(!form(m));
  assert.ok(focused(m) === opener(m));
});

test('a refused save puts the keyboard on the reason, and both buttons work again', async (t) => {
  const { m, answer } = await saving(t, () => json(400, { error: 'That name is taken.' }));
  await answer();
  await m.settle();
  assert.ok(!status(m.box, 'Saving…'), 'the line is gone');
  assert.equal(focused(m).attributes.role, 'alert');
  assert.ok(focused(m).textContent.includes('That name is taken.'));
  assertOn(save(m));
  assertOn(cancel(m));
  await press(cancel(m));
  assert.ok(!form(m), 'Cancel works');
});

const two = [preset('a', 'First'), preset('b', 'Second')];
const remove = (m: M, name: string) => find(m.box, (n) => n.attributes['aria-label'] === `Remove preset ${name}`)!;
const row = (m: M, name: string) => find(m.box, (n) => n.nodeName === 'LI' && n.textContent.includes(name))!;
const REMOVING = 'Removing the preset…';

async function removal(t: TestContext, answerWith: () => Response) {
  const m = await loop(t, two);
  const answer = held(m, 'DELETE /api/presets/b', answerWith);
  await press(remove(m, 'Second'));
  await turn();
  const lines = (m.box.all() as Node_[]).filter((n) => n.attributes.role === 'status' && n.textContent === REMOVING);
  assert.equal(lines.length, 1, 'one line');
  assert.ok(status(row(m, 'Second'), REMOVING) === lines[0], 'in the row being removed');
  assertOff(remove(m, 'First'), lines[0]);
  assertOff(remove(m, 'Second'), lines[0]);
  assert.ok(focused(m) === remove(m, 'Second'), 'the keyboard stays on the pressed button');
  return { m, answer };
}

test('while a preset is removed every Remove is off and sends nothing; then the keyboard is on the heading', async (t) => {
  const { m, answer } = await removal(t, () => json(200, done));
  await press(remove(m, 'First'));
  // Back to the button that was pressed: the press above moved the keyboard itself.
  remove(m, 'Second').focus();
  await press(remove(m, 'Second'));
  await turn();
  assert.equal(sent(m, 'DELETE').length, 1, 'only one request');

  await answer();
  await m.settle();
  assert.ok(!status(m.box, REMOVING), 'the line is gone');
  assert.ok(focused(m) === byText(m.box, 'h2', 'Your own presets'));
});

test('a refused removal keeps the preset and the keyboard stays on the pressed button', async (t) => {
  const { m, answer } = await removal(t, () => json(409, { error: 'A loop uses it.' }));
  await answer();
  await m.settle();
  assert.ok(!status(m.box, REMOVING), 'the line is gone');
  assert.ok(row(m, 'Second'), 'the preset is still there');
  assert.ok(focused(m) === remove(m, 'Second'));
  assertOn(remove(m, 'First'));
  assertOn(remove(m, 'Second'));
});
