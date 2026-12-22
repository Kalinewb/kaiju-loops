// The "Can't reach VibMngr" screen and the plain words an unreachable or unreadable server gives: the screen with its three
// checks and its retry, the line after a retry that fails, and how web/src/lib/api.ts turns each failure into an ApiError.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted } from './helpers/web-harness.ts';
import { until } from './helpers/settle.ts';
import type { TestContext } from 'node:test';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { ErrorBoundary } = await import('../web/src/app/error-screen.tsx');
const { ApiError, BAD_ANSWER, api, req, setUnauthorizedHandler } = await import('../web/src/lib/api.ts');
const { connection } = await import('../web/src/lib/connection.ts');

const OFFLINE = "Can't reach VibMngr right now. Check your connection, then try again.";
const STILL = 'Still no connection. Check the points above, then try again.';

const app = (t: TestContext, opts: Parameters<typeof mount>[2] = {}) =>
  mount(t, () => createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: ['/now'] }), children: createElement(ErrorBoundary, { children: createElement(App) }) }), opts);

/** Logged out, then a login that works while the next read of who you are cannot reach the server. */
async function offline(t: TestContext) {
  t.after(() => connection.report(true));
  const m = await app(t, { me: null });
  m.net.on('POST /api/auth/login', () => ({ ok: true }));
  m.net.on('GET /api/me', () => { throw new TypeError('fetch failed'); });
  const pw = find(m.box, (n) => n.nodeName === 'INPUT')!;
  await act(async () => { props(pw).onChange({ target: { value: 'correct horse' }, currentTarget: pw }); });
  await act(async () => { props(find(m.box, (n) => n.nodeName === 'FORM')).onSubmit({ preventDefault() {} }); });
  await until(() => byText(m.box, 'button', 'Try again'), 'the Try again button', { screen: m.box });
  return m;
}

const tryAgain = (m: Mounted) => byText(m.box, 'button', 'Try again');

test("an unreachable server shows 'Can't reach VibMngr' with three checks and a Try again button", async (t) => {
  const m = await offline(t);
  assert.equal(find(m.box, (n) => n.nodeName === 'H1')?.textContent, "Can't reach VibMngr");
  const items = m.box.all().filter((n) => n.nodeName === 'LI').map((n) => n.textContent);
  assert.equal(items.length, 3);
  assert.equal(items[0], 'Check that this device is online.');
  assert.match(items[1], /home network or a VPN/);
  assert.match(items[2], /^Check that the machine that runs it is on/);
  assert.ok(tryAgain(m));
  assert.ok(!m.view().includes('Still no connection'), 'no failed-retry line before a retry');
  assert.ok(!find(m.box, (n) => n.nodeName === 'HEADER'), 'the app is not shown');
});

test('Try again that still cannot reach the server says so; once it answers the app shows', async (t) => {
  const m = await offline(t);
  await press(tryAgain(m));
  await until(() => m.view().includes(STILL), 'the still-no-connection line', { screen: m.box });
  assert.ok(tryAgain(m), 'the button is back for another go');
  m.net.on('GET /api/me', () => ({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }));
  await press(tryAgain(m));
  await until(() => find(m.box, (n) => n.nodeName === 'HEADER'), 'the app', { screen: m.box });
  assert.ok(!m.view().includes("Can't reach VibMngr"));
  assert.ok(!m.view().includes(STILL));
});

/** Replaces fetch for one test and puts the real one back after. */
function fakeFetch(t: TestContext, answer: (url: string) => Response | Promise<Response>) {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string) => answer(url)) as typeof fetch;
  t.after(() => { globalThis.fetch = real; connection.report(true); setUnauthorizedHandler(() => {}); });
}

test('api.ts: a request that cannot reach the server is an ApiError with status 0, in plain words, and the connection is lost', async (t) => {
  fakeFetch(t, () => { throw new TypeError('fetch failed'); });
  const seen: boolean[] = [];
  const stop = connection.subscribe(() => seen.push(connection.lost()));
  t.after(stop);
  await assert.rejects(api.me(), (e: unknown) => {
    assert.ok(e instanceof ApiError);
    assert.equal(e.status, 0);
    assert.equal(e.message, OFFLINE);
    return true;
  });
  assert.equal(connection.lost(), true);
  assert.deepEqual(seen, [true]);
});

test('api.ts: a reply that is not JSON is BAD_ANSWER, whatever its status', async (t) => {
  for (const status of [200, 502]) {
    fakeFetch(t, () => new Response('<html><body>Bad gateway</body></html>', { status }));
    await assert.rejects(req('GET', '/plan'), (e: unknown) => {
      assert.ok(e instanceof ApiError);
      assert.equal(e.message, BAD_ANSWER);
      assert.equal(e.status, status);
      return true;
    });
  }
});

test("api.ts: a JSON error body keeps the server's own words", async (t) => {
  fakeFetch(t, () => json(409, { error: 'That name is taken.' }));
  await assert.rejects(req('POST', '/ideas', {}), (e: unknown) => {
    assert.ok(e instanceof ApiError);
    assert.equal(e.status, 409);
    assert.equal(e.message, 'That name is taken.');
    return true;
  });
  assert.equal(connection.lost(), false, 'the server was reached');
});

test('api.ts: a 401 calls the unauthorized handler, except on the login itself', async (t) => {
  fakeFetch(t, () => json(401, { error: 'Log in to continue.' }));
  let calls = 0;
  setUnauthorizedHandler(() => { calls++; });
  await assert.rejects(api.me(), (e: unknown) => e instanceof ApiError && e.status === 401);
  assert.equal(calls, 1, 'a 401 on /api/me tells the app the login ran out');
  await assert.rejects(api.login('wrong'), (e: unknown) => e instanceof ApiError && e.status === 401 && e.message === 'Log in to continue.');
  assert.equal(calls, 1, 'a 401 on the login is a wrong password, not an expired login');
});
