// The Account page: changing the password and logging out, mounting the whole app (web/src/screens/account).
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { createMemoryRouter } from 'react-router-dom';
import { byText, createElement, dialogs, eventSources, find, json, mount, press, props, store } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { until } from './helpers/settle.ts';
import type { TestContext } from 'node:test';

const { App } = await import('../web/src/app/App.tsx');
const { RAN_OUT } = await import('../web/src/app/Login.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { ErrorBoundary } = await import('../web/src/app/error-screen.tsx');
const { toast } = await import('../web/src/lib/toast.ts');

const SAVED = 'Password saved. You stay logged in here. Every other device has to log in again with the new password.';
const STATUS = { passwordSet: true, loggedIn: true, minPassword: 17 };

/** The app, on the Account page unless `at` says otherwise. The page reads the status as it opens, so it is opened once that answer is set. */
async function app(t: TestContext, at = '/account', status: () => Response | object = () => STATUS) {
  const router = createMemoryRouter(CATCH_ALL, { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(RouterShell, { router, children: createElement(ErrorBoundary, { children: createElement(App) }) }));
  m.net.on('GET /api/auth/status', status);
  m.net.on('GET /api/backups', () => ({ daily: [], manual: [], last_error: null }));
  if (at.startsWith('/account')) {
    await act(async () => { await router.navigate(at); });
    await m.settle();
  }
  return { ...m, router };
}

const header = (m: Mounted) => find(m.box, (n) => n.nodeName === 'HEADER');
const inputs = (m: Mounted) => m.box.all().filter((n) => n.nodeName === 'INPUT' && props(n)?.type === 'password') as Node_[];
const values = (m: Mounted) => inputs(m).map((n) => props(n).value);
const posts = (m: Mounted, path: string) => m.net.sent.filter((s) => s.method === 'POST' && s.path === path);
const changes = (m: Mounted) => posts(m, '/api/auth/change-password');
/** What the field's note says: the refusal, or else the hint. */
const note = (m: Mounted, i: number) => {
  const id = inputs(m)[i].attributes['aria-describedby'];
  return id ? find(m.box, (n) => n.attributes.id === id)!.textContent : '';
};
const alerts = (m: Mounted) => m.box.all().filter((n) => (n as Node_).attributes.role === 'alert').map((n) => n.textContent);

async function type(m: Mounted, ...typed: string[]) {
  for (const [i, value] of typed.entries()) await act(async () => { props(inputs(m)[i]).onChange({ target: { value }, currentTarget: { value } }); });
}
async function save(m: Mounted) {
  await act(async () => { props(find(m.box, (n) => n.nodeName === 'FORM')).onSubmit({ preventDefault() {} }); });
  await m.settle();
}

test('the View panel leads to the Account page and closes; the four tabs stay', async (t) => {
  const m = await app(t, '/now');
  await press(find(header(m)!, (n) => n.nodeName === 'BUTTON' && n.textContent.startsWith('View:')));
  assert.ok(byText(m.box, 'h3', 'Account'));
  const link = byText(m.box, 'a', 'Password, access tokens, safety copies, log out')!;
  assert.equal(link.attributes.href, '/account');
  await press(link);
  await m.settle();
  assert.equal(m.router.state.location.pathname, '/account');
  assert.equal(dialogs(m.box).length, 0);
  assert.equal(find(m.box, (n) => n.nodeName === 'H1')?.textContent, 'Account');
  assert.deepEqual(m.box.all().filter((n) => n.nodeName === 'H2').map((n) => n.textContent), ['Log out']);
  const pages = find(m.box, (n) => n.attributes['aria-label'] === 'More about your account')!;
  assert.deepEqual(pages.all().filter((n) => n.nodeName === 'A').map((n) => (n as Node_).attributes.href), ['/account/password', '/account/copies', '/account/tokens']);
  const tabs = find(header(m)!, (n) => n.attributes['data-nav'] === 'top')!;
  assert.deepEqual(tabs.all().filter((n) => n.nodeName === 'A').map((n) => n.textContent), ['Now', 'Plan', 'Insights', 'Loops']);
});

test('a right change sends one request, however often it is pressed, empties the fields and says so', async (t) => {
  const m = await app(t, '/account/password');
  let answer!: (reply: object) => void;
  m.net.on('POST /api/auth/change-password', () => new Promise<object>((done) => { answer = done; }));
  assert.deepEqual(inputs(m).map((n) => props(n).autoComplete), ['current-password', 'new-password', 'new-password']);
  await type(m, 'the old password', 'a much newer password', 'a much newer password');
  const submit = () => props(find(m.box, (n) => n.nodeName === 'FORM')).onSubmit({ preventDefault() {} });
  await act(async () => { submit(); submit(); });
  await act(async () => { submit(); });
  assert.equal(props(byText(m.box, 'button', 'Save the new password')!)['aria-disabled'], true);
  await act(async () => { answer({ ok: true }); });
  await m.settle();
  assert.deepEqual(changes(m).map((s) => s.body), [{ current: 'the old password', next: 'a much newer password' }]);
  assert.deepEqual(values(m), ['', '', '']);
  assert.equal(find(m.box, (n) => n.attributes.role === 'status' && n.textContent === SAVED) !== undefined, true);
  // A password stays out of the messages, the storage and the address.
  assert.equal(m.view().includes('newer password'), false);
  assert.equal([...store.values()].join().includes('password'), false);
  assert.equal(m.router.state.location.pathname + m.router.state.location.search, '/account/password');
});

test('empty fields and two different new passwords send nothing and say why at the field', async (t) => {
  const m = await app(t, '/account/password');
  await save(m);
  assert.deepEqual([note(m, 0), note(m, 1), note(m, 2)], ['Type your password now.', 'Type a new password.', 'Type the new password again.']);
  await type(m, 'the old password', 'a much newer password', 'a much newer passwork');
  await save(m);
  assert.equal(note(m, 2), 'The two new passwords are not the same.');
  assert.deepEqual(alerts(m), ['The two new passwords are not the same.']);
  assert.equal(changes(m).length, 0);
  assert.deepEqual(values(m), ['the old password', 'a much newer password', 'a much newer passwork']);
});

test('a refusal shows the server\'s words where they belong, keeps what was typed and never asks to log in', async (t) => {
  const m = await app(t, '/account/password');
  let answer = json(500, {});
  m.net.on('POST /api/auth/change-password', () => answer);
  await type(m, 'old', 'newer', 'newer');

  answer = json(401, { error: 'Your current password is wrong.' });
  await save(m);
  assert.equal(note(m, 0), 'Your current password is wrong.');
  assert.ok(header(m), 'the app stays');
  assert.equal(byText(m.box, 'button', 'Log in'), undefined);

  answer = json(400, { error: 'The new password must be at least 17 characters.' });
  await save(m);
  assert.equal(note(m, 1), 'The new password must be at least 17 characters.');
  assert.equal(note(m, 0), '', 'the earlier refusal is gone');

  answer = json(429, { error: 'Too many wrong passwords. Try again in 2 minutes.' });
  await save(m);
  assert.deepEqual(alerts(m), ['Too many wrong passwords. Try again in 2 minutes.']);
  assert.equal(note(m, 0), '');
  assert.deepEqual(values(m), ['old', 'newer', 'newer']);
  assert.equal(m.view().includes(SAVED), false);
});

test('Log out shows the plain login screen, closes the live connection, and logging in brings the app back', async (t) => {
  const m = await app(t);
  m.net.on('POST /api/auth/logout', () => ({ ok: true }));
  assert.match(m.view(), /You need your password to come back\. The loops keep working\./);
  assert.equal(eventSources.length, 1);
  await act(async () => { toast('Goal added.', { action: { label: 'Undo', run: () => {} } }); });
  await press(byText(m.box, 'button', 'Log out'));
  await m.settle();
  assert.equal(posts(m, '/api/auth/logout').length, 1);
  assert.ok(byText(m.box, 'button', 'Log in'));
  assert.equal(m.view().includes(RAN_OUT), false);
  assert.equal(header(m), undefined, 'no top bar');
  assert.equal(inputs(m).length, 1, 'the Account page is gone, not hidden');
  assert.equal(m.view().includes('Goal added.'), false, 'no message or Undo is left');
  assert.ok(eventSources[0].closed);

  const projectReads = () => m.net.sent.filter((s) => s.method === 'GET' && s.path === '/api/projects').length;
  const before = projectReads();
  m.net.on('POST /api/auth/login', () => ({ ok: true }));
  await type(m, 'the password');
  await save(m);
  await until(() => header(m), 'the app after login', { screen: m.box });
  await until(() => projectReads() > before, 'the list read again', { screen: m.box });
  assert.equal(eventSources.length, 2);
});

test('a failed log out says why and the app stays', async (t) => {
  const m = await app(t);
  m.net.on('POST /api/auth/logout', () => json(503, { error: 'The server is busy. Try again.' }));
  await press(byText(m.box, 'button', 'Log out'));
  await m.settle();
  assert.deepEqual(alerts(m), ['The server is busy. Try again.']);
  assert.ok(header(m));
  assert.ok(!eventSources[0].closed);
});

test('the hint holds the number the server gives', async (t) => {
  const m = await app(t, '/account/password');
  assert.equal(note(m, 1), 'At least 17 characters.');
});

test('when the status cannot be read there is no hint and the form still works', async (t) => {
  const m = await app(t, '/account/password', () => json(500, { error: 'No.' }));
  assert.equal(note(m, 1), '');
  m.net.on('POST /api/auth/change-password', () => ({ ok: true }));
  await type(m, 'old', 'newer', 'newer');
  await save(m);
  assert.equal(changes(m).length, 1);
  assert.ok(m.view().includes(SAVED));
});
