// Account: the four buttons that send a request say 'Saving…' while it is out and keep the keyboard.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { AccountScreen } = await import('../web/src/screens/account/AccountScreen.tsx');
const { AccessTokens } = await import('../web/src/screens/account/AccessTokens.tsx');
const { PasswordForm } = await import('../web/src/screens/account/PasswordForm.tsx');
const { clearToasts } = await import('../web/src/lib/toast.ts');

const MADE_UP = 'vmt_MADE_UP_FOR_THIS_TEST';
const TOKENS = [
  { id: 't1', name: 'Nightly script', scope: 'read', created_at: 0, last_used: null },
  { id: 't2', name: 'Helper', scope: 'operate', created_at: 0, last_used: null },
];

const all = (m: Mounted) => m.box.all() as Node_[];
const active = () => (globalThis.document as any).activeElement as Node_ | null;

/** Draws the section a test is about; the access tokens unless it says otherwise. */
async function screen(t: TestContext, section: () => ReactElement = AccessTokens) {
  const m = await mount(t, () => createElement(MemoryRouter, { children: createElement(section) }));
  t.after(() => clearToasts());
  m.net.on('GET /api/auth/status', () => ({ passwordSet: true, loggedIn: true, minPassword: 12 }));
  m.net.on('GET /api/backups', () => ({ daily: [], manual: [], last_error: null }));
  m.net.on('GET /api/tokens', () => TOKENS);
  if (section === AccessTokens) {
    await press(byText(m.box, 'button', 'Show access tokens'));
    await m.settle();
  }
  return m;
}

/** The form that holds the button with this label. */
const formOf = (m: Mounted, label: string) => all(m).find((n) => n.nodeName === 'FORM' && n.textContent.includes(label))!;

async function fillPassword(m: Mounted) {
  const fields = all(m).filter((n) => n.nodeName === 'INPUT' && props(n).type === 'password');
  for (const [i, value] of ['made-up old one', 'made-up new one', 'made-up new one'].entries()) {
    await act(async () => { props(fields[i]).onChange({ target: { value } }); });
  }
}

/** A press as the browser does it: the keyboard goes to the button, and a button that sends a form submits it. */
async function push(m: Mounted, button: Node_) {
  await press(button);
  if (props(button).type === 'submit') {
    let form: Node_ = button;
    while (form.nodeName !== 'FORM') form = form.parentNode as Node_;
    await act(async () => { props(form).onSubmit({ preventDefault() {} }); });
  }
}

interface Case { name: string; section?: () => ReactElement; key: string; method: string; path: string; button: (m: Mounted) => Node_; ready?: (m: Mounted) => Promise<void> }
const CASES: Case[] = [
  { name: 'Save the new password', section: PasswordForm, key: 'POST /api/auth/change-password', method: 'POST', path: '/api/auth/change-password', button: (m) => byText(formOf(m, 'Save the new password'), 'button', 'Save the new password')!, ready: fillPassword },
  { name: 'Make a token', key: 'POST /api/tokens', method: 'POST', path: '/api/tokens', button: (m) => byText(m.box, 'button', 'Make a token')! },
  { name: 'Remove', key: 'DELETE /api/tokens/t1', method: 'DELETE', path: '/api/tokens/t1', button: (m) => find(m.box, (n) => n.attributes['aria-label'] === 'Remove Nightly script')! },
  { name: 'Log out', section: AccountScreen, key: 'POST /api/auth/logout', method: 'POST', path: '/api/auth/logout', button: (m) => byText(m.box, 'button', 'Log out')! },
];

/** Every 'Saving…' line now on the page. */
const saving = (m: Mounted) => all(m).filter((n) => n.attributes.role === 'status' && n.textContent === 'Saving…');

for (const c of CASES) {
  test(`${c.name}: says 'Saving…' while out, sends once, and after a refusal the keyboard is still on it`, async (t) => {
    const m = await screen(t, c.section);
    await c.ready?.(m);
    let answer!: (r: Response) => void;
    m.net.on(c.key, () => new Promise<Response>((done) => { answer = done; }));
    const sent = () => m.net.sent.filter((s) => s.method === c.method && s.path === c.path).length;
    assert.equal(saving(m).length, 0);

    await push(m, c.button(m));
    const busy = c.button(m);
    assert.equal(props(busy)['aria-disabled'], true);
    assert.equal(props(busy).disabled, undefined);
    assert.equal(saving(m).length, 1, 'only this part of the page says it');
    assert.equal(busy.attributes['aria-describedby'], saving(m)[0].attributes.id);
    await push(m, busy);
    assert.equal(sent(), 1, 'the second press sends nothing');

    await act(async () => { answer(json(500, { error: 'Not now.' })); });
    await m.settle();
    assert.equal(saving(m).length, 0);
    const after = c.button(m);
    assert.equal(props(after)['aria-disabled'], undefined);
    assert.equal(props(after).disabled, undefined);
    assert.equal(active(), after);
    await push(m, after);
    assert.equal(sent(), 2);
    await act(async () => { answer(json(500, { error: 'Not now.' })); });
    await m.settle();
  });
}

test('while one removal is out, the other Remove sends nothing', async (t) => {
  const m = await screen(t);
  let answer!: (r: Response) => void;
  m.net.on('DELETE /api/tokens/t1', () => new Promise<Response>((done) => { answer = done; }));
  const other = () => find(m.box, (n) => n.attributes['aria-label'] === 'Remove Helper')!;
  await press(find(m.box, (n) => n.attributes['aria-label'] === 'Remove Nightly script'));
  assert.equal(props(other())['aria-disabled'], true);
  await press(other());
  assert.equal(m.net.sent.filter((s) => s.method === 'DELETE').length, 1);
  await act(async () => { answer(json(200, { ok: true })); });
  await m.settle();
});

test('a good removal moves the keyboard to the section\'s heading', async (t) => {
  const m = await screen(t);
  m.net.on('DELETE /api/tokens/t1', () => ({ ok: true }));
  await press(find(m.box, (n) => n.attributes['aria-label'] === 'Remove Nightly script'));
  await m.settle();
  assert.equal(saving(m).length, 0);
  assert.equal(active()?.nodeName, 'H2');
  assert.equal(active()?.textContent, 'Access tokens');
});

test('a new token gets the keyboard', async (t) => {
  const m = await screen(t);
  m.net.on('POST /api/tokens', () => ({ id: 't3', token: MADE_UP, scope: 'read' }));
  await push(m, byText(m.box, 'button', 'Make a token')!);
  await m.settle();
  assert.equal(saving(m).length, 0);
  assert.equal(active()?.attributes['aria-label'], 'Your new access token');
});
