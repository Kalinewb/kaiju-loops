// Where no password exists yet, the login screen shows how to set one instead of a field that cannot work
// (web/src/app/Login.tsx). With a password, while the status is read and when it cannot be read, it is as before.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { page } from './helpers/web-page.ts';
import { PASSWORD_ASK, PASSWORD_STEPS } from '../shared/passwordHelp.ts';

const { Login } = await import('../web/src/app/Login.tsx');

const STATUS = 'GET /api/auth/status';
const NONE = 'No password has been set yet.';
const STILL = 'There is still no password.';
const status = (passwordSet: boolean) => ({ passwordSet, loggedIn: false, minPassword: 8 });

/** The login screen, drawn only after the fake server has its answer for the status. */
async function open(t: TestContext, answer: () => Response | object, ranOut = false, settled = true) {
  let show = () => {};
  function Later() {
    const [on, setOn] = useState(false);
    show = () => setOn(true);
    return on ? createElement(Login, { onDone: () => {}, ranOut }) : null;
  }
  const m = await mount(t, () => createElement(Later), { me: null });
  m.net.on(STATUS, answer);
  await act(async () => { show(); });
  if (settled) await m.settle();
  return m;
}

const all = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
const passwordInput = (box: Node_) => find(box, (n) => n.nodeName === 'INPUT' && props(n)?.type === 'password');
const again = (box: Node_) => byText(box, 'button', 'I have set it');
const statusLine = (box: Node_) => find(box, (n) => n.attributes.role === 'status')!;
const reads = (m: { net: { sent: { path: string }[] } }) => m.net.sent.filter((s) => s.path === '/api/auth/status').length;
const realButtons = (box: Node_) => {
  const buttons = all(box, 'BUTTON');
  assert.ok(buttons.length > 0);
  for (const b of buttons) assert.match(String(props(b).className), /\bmin-h-target\b/);
  assert.ok(!find(box, (n) => n.attributes.role === 'button'), 'nothing only pretends to be a button');
};
/** The screen as it was before: the field, the button and the help closed under its summary. */
const usual = (box: Node_) => {
  assert.ok(passwordInput(box));
  assert.ok(byText(box, 'button', 'Log in'));
  assert.ok(byText(box, 'summary', 'Forgot your password?'));
  assert.ok(box.textContent.includes('Log in to continue'));
  assert.ok(!box.textContent.includes(NONE));
  assert.ok(!again(box));
  realButtons(box);
};

test('without a password there is no field, and the steps are shown open', async (t) => {
  const m = await open(t, () => status(false));
  assert.equal(all(m.box, 'INPUT').length, 0);
  assert.ok(!byText(m.box, 'button', 'Log in'));
  assert.equal(all(m.box, 'DETAILS').length, 0, 'nothing is closed away');
  assert.ok(byText(m.box, 'h1', 'VibMngr'));
  assert.ok(byText(m.box, 'p', NONE));
  assert.ok(byText(m.box, 'p', 'Choose one on the computer that runs VibMngr:'));
  assert.deepEqual(all(m.box, 'CODE').map((n) => n.textContent.trim()), PASSWORD_STEPS.map((s) => s.command));
  for (const s of PASSWORD_STEPS) assert.ok(m.view().includes(s.when), s.when);
  assert.ok(byText(m.box, 'p', PASSWORD_ASK));
  assert.ok(again(m.box));
  assert.equal(all(m.box, 'BUTTON').length, 1);
  assert.equal(statusLine(m.box).textContent, '');
  assert.equal(reads(m), 1);
  realButtons(m.box);
});

test('I have set it: says so while there is still none, then brings the form with the keyboard in the field', async (t) => {
  let set = false;
  const m = await open(t, () => status(set));
  await press(again(m.box));
  await m.settle();
  assert.equal(statusLine(m.box).textContent, STILL);
  assert.ok(!passwordInput(m.box));
  set = true;
  await press(again(m.box));
  await m.settle();
  usual(m.box);
  assert.ok((page as any).activeElement === passwordInput(m.box), 'the keyboard is in the password field');
  assert.ok(!m.view().includes(STILL));
  assert.equal(reads(m), 3);
});

test('I have set it: when the status cannot be read it says why and stays', async (t) => {
  let down = false;
  const m = await open(t, () => (down ? json(500, { error: 'Something went wrong.' }) : status(false)));
  down = true;
  await press(again(m.box));
  await m.settle();
  assert.equal(statusLine(m.box).textContent, 'Something went wrong.');
  assert.ok(again(m.box));
  assert.ok(!passwordInput(m.box));
});

test('with a password the screen is as before', async (t) => {
  const m = await open(t, () => status(true));
  usual(m.box);
  assert.equal(reads(m), 1);
});

test('while the status is read the screen is as before', async (t) => {
  let answer = (_: object) => {};
  const m = await open(t, () => new Promise<object>((done) => { answer = done; }), false, false);
  assert.equal(reads(m), 1);
  usual(m.box);
  await act(async () => { answer(status(false)); });
  await m.settle();
  assert.ok(!passwordInput(m.box));
});

test('when the status cannot be read the screen is as before', async (t) => {
  const m = await open(t, () => json(500, { error: 'Something went wrong.' }));
  usual(m.box);
  assert.ok(!m.view().includes('Something went wrong.'));
});

test('a login that ran out does not read the status and is as before', async (t) => {
  const m = await open(t, () => status(false), true);
  usual(m.box);
  assert.equal(reads(m), 0);
});
