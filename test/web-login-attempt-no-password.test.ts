// A login attempt that is refused because no password exists brings the steps to set one (web/src/app/Login.tsx), also
// when the status could not be read and on the form of a login that ran out. Every other refusal shows as it did.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { page } from './helpers/web-page.ts';
import { PASSWORD_STEPS } from '../shared/passwordHelp.ts';
import { words } from '../shared/words.ts';

const { Login, RAN_OUT } = await import('../web/src/app/Login.tsx');

const NONE = 'No password has been set yet.';
const TYPED = 'a password I typed';
const REFUSAL = words('login_no_password');
const refused = () => json(503, { error: REFUSAL.plain, code: REFUSAL.code, tech: REFUSAL.tech });

/** The login screen with a status that cannot be read (or, for a login that ran out, is not read). */
async function open(t: TestContext, ranOut = false) {
  let show = () => {};
  function Later() {
    const [on, setOn] = useState(false);
    show = () => setOn(true);
    return on ? createElement(Login, { onDone: () => {}, ranOut }) : null;
  }
  const m = await mount(t, () => createElement(Later), { me: null });
  m.net.on('GET /api/auth/status', () => json(500, { error: 'Something went wrong.' }));
  await act(async () => { show(); });
  await m.settle();
  return m;
}
type Screen = Awaited<ReturnType<typeof open>>;

const all = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
const passwordInput = (box: Node_) => find(box, (n) => n.nodeName === 'INPUT' && props(n)?.type === 'password');
const again = (box: Node_) => byText(box, 'button', 'I have set it');
const sent = (m: Screen, path: string) => m.net.sent.filter((s) => s.path === path).length;

/** Types a password and sends the form, as Enter in the field does. */
async function attempt(m: Screen) {
  const pw = passwordInput(m.box)!;
  await act(async () => { props(pw).onChange({ target: { value: TYPED }, currentTarget: { value: TYPED } }); });
  await act(async () => { await props(find(m.box, (n) => n.nodeName === 'FORM')!).onSubmit({ preventDefault() {} }); });
  await m.settle();
}

const stepsShown = (m: Screen) => {
  assert.ok(!passwordInput(m.box), 'no password field');
  assert.ok(!find(m.box, (n) => n.nodeName === 'FORM'));
  assert.equal(all(m.box, 'DETAILS').length, 0, 'nothing is closed away');
  assert.ok(byText(m.box, 'p', NONE));
  assert.deepEqual(all(m.box, 'CODE').map((n) => n.textContent.trim()), PASSWORD_STEPS.map((s) => s.command));
  assert.ok(again(m.box));
  assert.ok((page as any).activeElement === again(m.box), 'the keyboard is on "I have set it"');
};

const emptyForm = (m: Screen) => {
  const pw = passwordInput(m.box)!;
  assert.ok(pw);
  assert.equal(props(pw).value, '');
  assert.ok((page as any).activeElement === pw, 'the keyboard is in the field');
  assert.ok(!find(m.box, (n) => n.attributes.role === 'alert'), 'no old refusal');
  assert.ok(!m.view().includes(REFUSAL.plain));
};

test('a refused attempt brings the steps, and I have set it brings back an empty form', async (t) => {
  const m = await open(t);
  assert.ok(passwordInput(m.box), 'the status could not be read, so the form shows');
  m.net.on('POST /api/auth/login', refused);
  await attempt(m);
  stepsShown(m);
  assert.equal(sent(m, '/api/auth/login'), 1, 'one press, one login request');
  assert.equal(sent(m, '/api/auth/status'), 1, 'only the read made when the screen opened');

  m.net.on('GET /api/auth/status', () => ({ passwordSet: true, loggedIn: false, minPassword: 8 }));
  await press(again(m.box));
  await m.settle();
  emptyForm(m);
});

test('the same from the form of a login that ran out', async (t) => {
  const m = await open(t, true);
  assert.ok(m.view().includes(RAN_OUT));
  m.net.on('POST /api/auth/login', refused);
  await attempt(m);
  stepsShown(m);
  assert.equal(sent(m, '/api/auth/login'), 1);
  assert.equal(sent(m, '/api/auth/status'), 0);

  m.net.on('GET /api/auth/status', () => ({ passwordSet: true, loggedIn: false, minPassword: 8 }));
  await press(again(m.box));
  await m.settle();
  emptyForm(m);
  assert.ok(m.view().includes(RAN_OUT));
});

for (const [name, status, error] of [
  ['a wrong password', 401, 'Wrong password.'],
  ['a 503 without this code', 503, 'VibMngr is busy. Try again in a moment.'],
] as const) {
  test(`${name} keeps the form, what was typed and the server's sentence`, async (t) => {
    const m = await open(t);
    m.net.on('POST /api/auth/login', () => json(status, { error }));
    await attempt(m);
    assert.equal(props(passwordInput(m.box)!).value, TYPED);
    assert.equal(find(m.box, (n) => n.attributes.role === 'alert')!.textContent, error);
    assert.ok(byText(m.box, 'summary', 'Forgot your password?'));
    assert.ok(!props(all(m.box, 'DETAILS')[0]!).open, 'the steps stay closed');
    assert.ok(!again(m.box));
    assert.ok(!m.view().includes(NONE));
  });
}
