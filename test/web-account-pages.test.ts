// Account is a short page of links: the password, the safety copies and the access tokens each have their own page.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { AppRoutes, RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');

const COPIES = { daily: [], manual: [], last_error: null };
const LINKS = [
  { title: 'Password', line: 'Change the password you log in with.', path: '/account/password' },
  { title: 'Safety copies', line: 'Copies of your data, made every day.', path: '/account/copies' },
  { title: 'Access tokens', line: 'Let another program or a script work with VibMngr for you.', path: '/account/tokens' },
];
const FAILED = 'The last daily copy did not work.';

/** The real routes, opened straight at `at`. The server's answers are set before anything is drawn. */
async function open(t: TestContext, at: string, backups: () => Response | object = () => COPIES, waits = false) {
  const router = createMemoryRouter(CATCH_ALL, { initialEntries: [at] });
  let show: () => void = () => {};
  function Later() { const [on, set] = useState(false); show = () => set(true); return on ? createElement(AppRoutes) : null; }
  const m = await mount(t, () => createElement(RouterShell, { router, children: createElement(Later) }));
  m.net.on('GET /api/backups', backups);
  m.net.on('GET /api/auth/status', () => ({ passwordSet: true, loggedIn: true, minPassword: 12 }));
  await act(async () => { show(); });
  // `settle` waits for every request, so a test of a read that never ends does not call it.
  if (!waits) await m.settle();
  const all = () => m.box.all() as Node_[];
  return {
    ...m, router, all,
    path: () => router.state.location.pathname,
    named: (name: string) => all().filter((n) => n.nodeName === name).map((n) => n.textContent),
    link: (href: string) => find(m.box, (n) => n.nodeName === 'A' && n.attributes.href === href)!,
    passwords: () => all().filter((n) => n.nodeName === 'INPUT' && props(n).type === 'password').length,
  };
}
type Opened = Awaited<ReturnType<typeof open>>;

async function follow(m: Opened, href: string) {
  await press(m.link(href));
  await m.settle();
}

/** What each page holds, and nothing of the other two. */
function onlyItsSection(m: Opened, path: string) {
  const { title } = LINKS.find((l) => l.path === path)!;
  assert.deepEqual(m.named('H1'), ['Account']);
  assert.deepEqual(m.named('H2'), [title]);
  assert.equal(m.passwords(), path === '/account/password' ? 3 : 0);
  assert.equal(!!byText(m.box, 'button', 'Make a copy now'), path === '/account/copies');
  assert.equal(!!byText(m.box, 'button', 'Show access tokens'), path === '/account/tokens');
  assert.equal(byText(m.box, 'button', 'Log out'), undefined);
  assert.equal(m.link('/account').textContent, 'Back to Account');
  assert.match(m.link('/account').attributes.class, /\bmin-h-target\b/);
}

function onlyLinks(m: Opened) {
  assert.deepEqual(m.named('H1'), ['Account']);
  assert.deepEqual(m.named('H2'), ['Log out']);
  assert.equal(m.passwords(), 0);
  assert.deepEqual(m.named('H3'), []);
  assert.deepEqual(m.named('BUTTON'), ['Log out']);
  assert.deepEqual(m.named('A'), LINKS.map((l) => l.title + l.line));
}

test('Account draws the three links and Log out, and nothing of their sections', async (t) => {
  const m = await open(t, '/account');
  onlyLinks(m);
  for (const l of LINKS) assert.match(m.link(l.path).attributes.class, /\bmin-h-target\b/);
  assert.equal(m.net.sent.some((s) => s.path === '/api/tokens'), false);
});

test('each link opens its page with only its own section, and the way back works', async (t) => {
  const m = await open(t, '/account');
  for (const l of LINKS) {
    await follow(m, l.path);
    assert.equal(m.path(), l.path);
    onlyItsSection(m, l.path);
    await follow(m, '/account');
    assert.equal(m.path(), '/account');
    onlyLinks(m);
  }
});

for (const { path } of LINKS) {
  test(`${path} opens directly`, async (t) => {
    const m = await open(t, path);
    assert.equal(m.path(), path);
    onlyItsSection(m, path);
    assert.equal(m.net.sent.some((s) => s.path === '/api/tokens'), false);
  });
}

test('a failed daily copy is said on the link to the safety copies, in the warning colour', async (t) => {
  const m = await open(t, '/account', () => ({ ...COPIES, last_error: 'There is no room left.' }));
  const link = m.link('/account/copies');
  assert.equal(link.textContent, `Safety copies${FAILED}`);
  const line = find(link, (n) => n.textContent === FAILED && n.nodeName === 'SPAN')!;
  assert.match(line.attributes.class, /\btext-warn\b/);
});

test('when the safety copies cannot be read, the ordinary line stands', async (t) => {
  const m = await open(t, '/account', () => json(500, { error: 'No.' }));
  assert.ok(m.net.sent.some((s) => s.path === '/api/backups'));
  onlyLinks(m);
});

test('while the safety copies are being read, the ordinary line stands', async (t) => {
  const m = await open(t, '/account', () => new Promise<object>(() => {}), true);
  assert.ok(m.net.sent.some((s) => s.path === '/api/backups'));
  onlyLinks(m);
});
