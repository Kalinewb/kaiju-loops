// The password, the access tokens and Log out, when no answer comes: each ends with a plain reason and can be pressed again.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import { MemoryRouter, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { AccessTokens } = await import('../web/src/screens/account/AccessTokens.tsx');
const { PasswordForm } = await import('../web/src/screens/account/PasswordForm.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { SEND_LIMIT_MS } = await import('../web/src/lib/api.ts');
const { connection } = await import('../web/src/lib/connection.ts');
const { setMe } = await import('../web/src/lib/me.ts');

const PLAIN = 'VibMngr did not answer in time. It may still have been done, so look before you do it again.';
const TECH = 'no answer to the request within the time limit of 30 seconds; the server may have processed the request';
const PASSWORD_PLAIN = 'VibMngr did not answer in time. The new password may already be saved. Try again, and if your password now is refused, the new one is in use.';
const PASSWORD_TECH = 'no answer to the password change within the time limit of 30 seconds; the server may have processed the request';
const FIRST = 'vmt_THE_FIRST_TOKEN', LATE = 'vmt_THE_LATE_TOKEN';
const SCRIPT = { id: 't1', name: 'Nightly script', scope: 'read', created_at: 0, last_used: null };
const STATUS = { passwordSet: true, loggedIn: true, minPassword: 12 };

/** Lets promises and drawing run without moving the clock, which the tests move by hand. */
const flush = async () => { for (let i = 0; i < 20; i++) await act(async () => { await new Promise<void>((r) => setImmediate(r)); }); };

/** Runs the mounted page on a clock that stands still. Each held answer waits until the test gives it. */
function clock(t: TestContext, m: Mounted) {
  const answers: ((r: Response) => void)[] = [];
  const hold = (key: string) => m.net.on(key, () => new Promise<Response>((r) => { answers.push(r); }));
  const freeze = () => t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = async (ms: number) => { await act(async () => { t.mock.timers.tick(ms); }); await flush(); };
  const tap = async (n: Node_ | undefined) => { await press(n); await flush(); };
  const respond = async (body: unknown) => { await act(async () => { answers.at(-1)!(json(200, body)); }); await flush(); await tick(100); };
  const submit = async () => { await act(async () => { props(find(m.box, (n) => n.nodeName === 'FORM')).onSubmit({ preventDefault() {} }); }); await flush(); };
  const button = (label: string) => byText(m.box, 'button', label);
  const sent = (method: string, path: string) => m.net.sent.filter((s) => s.method === method && s.path.startsWith(path)).length;
  const advanced = async () => { await act(async () => setMe({ ...m.net.me, mode: 'advanced' })); await flush(); };
  const alerts = () => (m.box.all() as Node_[]).filter((n) => n.attributes.role === 'alert').map((n) => n.textContent.replace(/Show technical detail$/, '')).filter(Boolean);
  return { m, hold, freeze, tick, tap, respond, submit, button, sent, advanced, alerts };
}

// ---------- access tokens ----------

/** The access tokens, unfolded. `list` is what the server holds; a test may add to it. */
async function tokens(t: TestContext) {
  connection.report(true);
  const m = await mount(t, () => createElement(MemoryRouter, { children: createElement(Fragment, null, createElement(AccessTokens), createElement(ToastHost)) }));
  const list = [SCRIPT];
  m.net.on('GET /api/tokens', () => [...list]);
  await press(byText(m.box, 'button', 'Show access tokens'));
  await m.settle();
  const nameField = () => find(m.box, (n) => n.nodeName === 'INPUT' && props(n).type === 'text')!;
  const radios = () => (m.box.all() as Node_[]).filter((n) => n.nodeName === 'INPUT' && props(n).type === 'radio');
  const shown = () => { const f = find(m.box, (n) => n.attributes['aria-label'] === 'Your new access token'); return f ? String(props(f).value) : null; };
  const fill = async (name: string) => {
    await act(async () => { props(nameField()).onChange({ target: { value: name } }); });
    await act(async () => { props(radios()[1]).onChange({ target: radios()[1] }); });
  };
  const chosen = () => [props(nameField()).value, radios().find((n) => props(n).checked) && props(radios().find((n) => props(n).checked)!).value];
  return { ...clock(t, m), list, fill, chosen, shown };
}

test('making a token without an answer ends with the sentence, keeps the choice, reads the list again and can be sent again', async (t) => {
  const a = await tokens(t);
  a.hold('POST /api/tokens');
  await a.fill('Helper');
  a.freeze();
  await a.submit();
  const reads = a.sent('GET', '/api/tokens');
  await a.tick(SEND_LIMIT_MS - 1);
  await a.submit();
  assert.equal(a.sent('POST', '/api/tokens'), 1, 'still waiting, so the second press sends nothing');
  assert.deepEqual(a.alerts(), []);
  a.list.push({ ...SCRIPT, id: 't2', name: 'Made after all' });
  await a.tick(1);
  assert.deepEqual(a.alerts(), [PLAIN]);
  assert.deepEqual(a.chosen(), ['Helper', 'operate']);
  assert.equal(a.sent('GET', '/api/tokens'), reads + 1);
  assert.ok(a.button('Remove') && a.m.view().includes('Made after all'));
  await a.advanced();
  assert.ok(a.alerts()[0]!.includes(TECH));
  assert.ok(!a.m.view().includes(PLAIN));
  await a.submit();
  assert.equal(a.sent('POST', '/api/tokens'), 2);
});

test('a new token already shown stays, and one that comes with a late answer is never shown', async (t) => {
  const a = await tokens(t);
  a.m.net.on('POST /api/tokens', () => ({ id: 't2', token: FIRST, scope: 'operate' }));
  await a.fill('First');
  await a.submit();
  await a.m.settle();
  assert.equal(a.shown(), FIRST);
  a.hold('POST /api/tokens');
  await a.fill('Second');
  a.freeze();
  await a.submit();
  await a.tick(SEND_LIMIT_MS);
  assert.equal(a.shown(), FIRST);
  const before = a.m.view();
  await a.respond({ id: 't3', token: LATE, scope: 'operate' });
  assert.equal(a.shown(), FIRST);
  assert.equal(a.m.view(), before);
  assert.deepEqual(a.chosen(), ['Second', 'operate']);
});

test('removing a token without an answer says the sentence, reads the list again and Remove works again', async (t) => {
  const a = await tokens(t);
  a.hold('DELETE /api/tokens/t1');
  a.freeze();
  await a.tap(a.button('Remove'));
  const reads = a.sent('GET', '/api/tokens');
  await a.tick(SEND_LIMIT_MS - 1);
  assert.deepEqual(a.alerts(), []);
  await a.tick(1);
  assert.deepEqual(a.alerts(), [PLAIN]);
  assert.equal(a.sent('GET', '/api/tokens'), reads + 1);
  assert.equal(props(a.button('Remove')!)['aria-disabled'], undefined);
  await a.tap(a.button('Remove'));
  assert.equal(a.sent('DELETE', '/api/tokens/t1'), 2);
});

test('a token answer just before the limit counts', async (t) => {
  const a = await tokens(t);
  a.hold('POST /api/tokens');
  await a.fill('Helper');
  a.freeze();
  await a.submit();
  await a.tick(SEND_LIMIT_MS - 1);
  await a.respond({ id: 't2', token: FIRST, scope: 'operate' });
  assert.equal(a.shown(), FIRST);
  assert.deepEqual(a.alerts(), []);
  a.hold('DELETE /api/tokens/t1');
  await a.tap(a.button('Remove'));
  await a.tick(SEND_LIMIT_MS - 1);
  await a.respond({ ok: true });
  assert.deepEqual(a.alerts(), []);
});

// ---------- the password ----------

const TYPED = ['my old secret', 'my newer secret', 'my newer secret'];

async function password(t: TestContext) {
  connection.report(true);
  const m = await mount(t, () => createElement(PasswordForm));
  m.net.on('GET /api/auth/status', () => STATUS);
  const fields = () => (m.box.all() as Node_[]).filter((n) => n.nodeName === 'INPUT' && props(n).type === 'password');
  for (const [i, value] of TYPED.entries()) await act(async () => { props(fields()[i]).onChange({ target: { value } }); });
  const a = clock(t, m);
  a.hold('POST /api/auth/change-password');
  const values = () => fields().map((n) => props(n).value);
  return { ...a, values };
}

test('a password change without an answer says so in both wordings, keeps the fields and can be sent again', async (t) => {
  const a = await password(t);
  a.freeze();
  await a.submit();
  await a.tick(SEND_LIMIT_MS - 1);
  await a.submit();
  assert.equal(a.sent('POST', '/api/auth/change-password'), 1);
  assert.deepEqual(a.alerts(), []);
  await a.tick(1);
  assert.deepEqual(a.alerts(), [PASSWORD_PLAIN], 'one alert, for the whole form and not at a field');
  assert.deepEqual(a.values(), TYPED);
  assert.ok(!a.m.view().includes('Password saved.'));
  for (const word of TYPED) assert.ok(!a.alerts().join().includes(word));
  await a.advanced();
  assert.ok(a.alerts()[0]!.includes(PASSWORD_TECH));
  assert.ok(!a.m.view().includes(PASSWORD_PLAIN));
  for (const word of TYPED) assert.ok(!a.alerts().join().includes(word));
  await a.submit();
  assert.equal(a.sent('POST', '/api/auth/change-password'), 2);
});

test('a password answer just before the limit counts', async (t) => {
  const a = await password(t);
  a.freeze();
  await a.submit();
  await a.tick(SEND_LIMIT_MS - 1);
  await a.respond({ ok: true });
  assert.ok(a.m.view().includes('Password saved.'));
  assert.deepEqual(a.values(), ['', '', '']);
  assert.deepEqual(a.alerts(), []);
});

// ---------- logging out ----------

/** The whole app on the Account page, with Log out held. `end` makes every later read answer that the login is over. */
async function account(t: TestContext) {
  connection.report(true);
  const router = createMemoryRouter(CATCH_ALL, { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(RouterShell, { router, children: createElement(App) }));
  m.net.on('GET /api/auth/status', () => STATUS);
  m.net.on('GET /api/backups', () => ({ daily: [], manual: [], last_error: null }));
  await act(async () => { await router.navigate('/account'); });
  await m.settle();
  const a = clock(t, m);
  a.hold('POST /api/auth/logout');
  const end = () => m.net.on('GET /api/backups', () => json(401, { error: 'Log in to continue.' }));
  return { ...a, end };
}

test('Log out without an answer says the sentence and can be pressed again; a 401 on the next read brings the login page', async (t) => {
  const a = await account(t);
  a.freeze();
  await a.tap(a.button('Log out'));
  const reads = a.sent('GET', '/api/backups');
  await a.tick(SEND_LIMIT_MS - 1);
  await a.tap(a.button('Log out'));
  assert.equal(a.sent('POST', '/api/auth/logout'), 1);
  assert.deepEqual(a.alerts(), []);
  await a.tick(1);
  assert.deepEqual(a.alerts(), [PLAIN]);
  assert.equal(a.sent('GET', '/api/backups'), reads + 1);
  assert.equal(a.button('Log in'), undefined);
  await a.tap(a.button('Log out'));
  assert.equal(a.sent('POST', '/api/auth/logout'), 2);
  a.end();
  await a.tick(SEND_LIMIT_MS);
  assert.ok(a.button('Log in'));
});

test('a Log out answer just before the limit counts', async (t) => {
  const a = await account(t);
  a.freeze();
  await a.tap(a.button('Log out'));
  await a.tick(SEND_LIMIT_MS - 1);
  await a.respond({ ok: true });
  assert.ok(a.button('Log in'));
  assert.ok(!a.m.view().includes(PLAIN));
});
