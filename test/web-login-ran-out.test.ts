// A login that runs out during use: the login screen comes up over the app, the screens under it stay in memory but hidden
// with what was typed, a wrong password shows the server's own words, and a right one brings the screens back where they
// were, reading the lists again and giving the keyboard back to where it was (web/src/app/KeepUnderLogin.tsx).
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, json, mount, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { until } from './helpers/settle.ts';
import type { TestContext } from 'node:test';

const { App } = await import('../web/src/app/App.tsx');
const { RAN_OUT } = await import('../web/src/app/Login.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { ErrorBoundary } = await import('../web/src/app/error-screen.tsx');
const { readAgain } = await import('../web/src/lib/api.ts');
const { page } = await import('./helpers/web-page.ts');

const TYPED = 'Ship the live board';
const REFUSED = 'That password is not right.';

const app = (t: TestContext) =>
  mount(t, () => createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: ['/plan'] }), children: createElement(ErrorBoundary, { children: createElement(App) }) }));

const goalInput = (m: { box: Node_ }) => find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.type === 'text')!;
const passwordInput = (m: { box: Node_ }) => find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.type === 'password');
/** True when the node or any parent has the hidden attribute: the browser draws it nowhere and the keyboard skips it. */
const outOfSight = (n: Node_) => { for (let p: Node_ | null = n; p && p.nodeType === 1; p = p.parentNode as Node_ | null) if ('hidden' in p.attributes) return true; return false; };
const addButton = (m: { box: Node_ }) => byText(m.box, 'button', 'Add a goal')!;
const planReads = (m: { net: { sent: { method: string; path: string }[] } }) => m.net.sent.filter((s) => s.method === 'GET' && s.path === '/api/plan').length;
const logins = (m: { net: { sent: { method: string; path: string }[] } }) => m.net.sent.filter((s) => s.path === '/api/auth/login').length;

/** Signed in on Plan with text typed and the keyboard in the field, then the next read answers 401. */
async function ranOut(t: TestContext) {
  const m = await app(t);
  await until(() => byText(m.box, 'button', 'Add a goal'), 'the add-goal button', { screen: m.box });
  const field = goalInput(m);
  await act(async () => { (field as any).focus(); props(field).onChange({ target: { value: TYPED }, currentTarget: { value: TYPED } }); });
  assert.equal(props(goalInput(m)).value, TYPED);
  m.net.on('GET /api/plan', () => json(401, { error: 'Log in to continue.' }));
  await act(async () => { readAgain(); });
  await until(() => passwordInput(m), 'the login screen', { screen: m.box });
  return { m, field };
}

test('a login that runs out shows the login screen with the notice, and hides the screens with what was typed', async (t) => {
  const { m } = await ranOut(t);
  assert.ok(m.view().includes(RAN_OUT));
  assert.ok(passwordInput(m), 'the password field is there');
  const input = goalInput(m);
  assert.ok(input, 'the screens under it are still mounted');
  assert.equal(props(input).value, TYPED, 'what was typed is still in its field');
  assert.ok(outOfSight(input), 'the field is out of sight');
  assert.ok(outOfSight(addButton(m)), 'a button under the login is out of sight and out of keyboard reach');
  assert.ok(!outOfSight(passwordInput(m)!), 'the login form itself is in sight');
});

test('a wrong password shows the server\'s own words in the field and keeps the screens hidden', async (t) => {
  const { m } = await ranOut(t);
  // A 401 from the login itself must not count as another expired login: the form stays, with the refusal.
  m.net.on('POST /api/auth/login', () => json(401, { error: REFUSED }));
  const pw = passwordInput(m)!;
  await act(async () => { props(pw).onChange({ target: { value: 'nope' }, currentTarget: { value: 'nope' } }); });
  await act(async () => { props(find(m.box, (n) => n.nodeName === 'FORM' && !outOfSight(n))!).onSubmit({ preventDefault() {} }); });
  await until(() => m.view().includes(REFUSED), 'the refusal', { screen: m.box });
  assert.equal(logins(m), 1);
  assert.ok(m.view().includes(RAN_OUT), 'still the login screen');
  assert.ok(passwordInput(m));
  assert.ok(outOfSight(addButton(m)), 'the screens stay hidden');
  assert.equal(props(goalInput(m)).value, TYPED);
});

test('a right password shows the screens again with the typed text, reads the lists again and returns the keyboard', async (t) => {
  const { m, field } = await ranOut(t);
  const before = planReads(m);
  m.net.on('POST /api/auth/login', () => ({ ok: true }));
  m.net.on('GET /api/plan', () => ({ goals: [], ideas: [], projects: [] }));
  // Where the keyboard is while logging in: the login form, not the field.
  const pw = passwordInput(m)!;
  await act(async () => { (pw as any).focus(); props(pw).onChange({ target: { value: 'right' }, currentTarget: { value: 'right' } }); });
  await act(async () => { props(find(m.box, (n) => n.nodeName === 'FORM' && !outOfSight(n))!).onSubmit({ preventDefault() {} }); });
  await until(() => !passwordInput(m) && !outOfSight(addButton(m)), 'the screens back', { screen: m.box });
  assert.equal(m.view().includes(RAN_OUT), false, 'the notice is gone');
  assert.equal(props(goalInput(m)).value, TYPED, 'the typed text is intact');
  assert.ok(!outOfSight(goalInput(m)));
  await until(() => planReads(m) > before, 'the plan read again', { screen: m.box });
  assert.ok((page as any).activeElement === field, 'the keyboard is back in the field that had it');
});
