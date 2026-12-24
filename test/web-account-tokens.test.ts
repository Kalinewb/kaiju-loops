// The Account page's "Access tokens" (web/src/screens/account/AccessTokens.tsx).
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { byText, choose, createElement, find, json, mount, press, props, store } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { until } from './helpers/settle.ts';
import { dayMonth } from '../shared/day-month.ts';

const { AccountScreen } = await import('../web/src/screens/account/AccountScreen.tsx');
const { AccessTokens } = await import('../web/src/screens/account/AccessTokens.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { clearToasts } = await import('../web/src/lib/toast.ts');

const SECRET = 'vmt_THIS_IS_THE_NEW_TOKEN_0123456789';
const MADE = new Date(new Date().getFullYear(), 8, 13, 9, 0).getTime(), USED = new Date(new Date().getFullYear(), 8, 15, 9, 0).getTime();
const LIST = [
  { id: 't1', name: 'Nightly script', scope: 'read', created_at: MADE, last_used: USED },
  { id: 't2', name: 'Helper', scope: 'operate', created_at: MADE, last_used: null },
  { id: 't3', name: 'Laptop', scope: 'full', created_at: MADE, last_used: null },
];

async function screen(t: TestContext, list: () => Response | object = () => LIST) {
  const m = await mount(t, () => createElement(MemoryRouter, { children: createElement(Fragment, null, createElement(AccessTokens), createElement(ToastHost)) }));
  t.after(() => clearToasts());
  m.net.on('GET /api/tokens', list);
  return m;
}
async function show(m: Mounted) { await press(byText(m.box, 'button', 'Show access tokens')); await m.settle(); }
async function fold(m: Mounted) { await press(byText(m.box, 'button', 'Hide access tokens')); await m.settle(); }

const all = (m: Mounted) => m.box.all() as Node_[];
const rows = (m: Mounted) => all(m).find((n) => n.nodeName === 'UL' && n.attributes['aria-label'] === 'Access tokens')?.childNodes.map((n) => n.textContent);
const alerts = (m: Mounted) => all(m).filter((n) => n.attributes.role === 'alert').map((n) => n.textContent).filter(Boolean);
const sent = (m: Mounted, method: string) => m.net.sent.filter((s) => s.method === method && s.path.startsWith('/api/tokens'));
const nameField = (m: Mounted) => find(m.box, (n) => n.nodeName === 'INPUT' && props(n).type === 'text')!;
const tokenField = (m: Mounted) => find(m.box, (n) => n.nodeName === 'INPUT' && n.attributes['aria-label'] === 'Your new access token');
const radios = (m: Mounted) => all(m).filter((n) => n.nodeName === 'INPUT' && props(n).type === 'radio');
/** Everything the page holds: its words, and what its fields carry. */
const page = (m: Mounted) => m.view() + all(m).filter((n) => n.nodeName === 'INPUT').map((n) => String(props(n).value ?? '')).join(' ');
async function typeName(m: Mounted, value: string) {
  await act(async () => { props(nameField(m)).onChange({ target: { value }, currentTarget: { value } }); });
}
async function submit(m: Mounted) {
  await act(async () => { props(find(m.box, (n) => n.nodeName === 'FORM')).onSubmit({ preventDefault() {} }); });
  await m.settle();
}
async function makeOne(m: Mounted, name = 'Script') {
  await typeName(m, name);
  await submit(m);
}
function clipboard(t: TestContext, writeText: (s: string) => Promise<void>) {
  const was = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText } } });
  t.after(() => { if (was) Object.defineProperty(globalThis, 'navigator', was); else delete (globalThis as any).navigator; });
}

test('the Account page has the section just before Log out, and asks for nothing until the button is pressed', async (t) => {
  const m = await mount(t, () => createElement(MemoryRouter, { children: createElement(AccountScreen) }));
  m.net.on('GET /api/tokens', () => LIST);
  const headings = all(m).filter((n) => n.nodeName === 'H2').map((n) => n.textContent);
  assert.deepEqual(headings.slice(-2), ['Access tokens', 'Log out']);
  assert.match(m.view(), /another program or a script work with VibMngr for you/);
  assert.equal(sent(m, 'GET').length, 0);
  assert.equal(find(m.box, (n) => n.nodeName === 'INPUT' && props(n).type === 'text'), undefined);
  await show(m);
  assert.equal(sent(m, 'GET').length, 1);
});

test('the list says each name, level, day made and day last used, and the form offers three levels', async (t) => {
  const m = await screen(t);
  await show(m);
  const day = dayMonth(MADE);
  assert.deepEqual(rows(m), [
    `Nightly scriptLook only · Made ${day} · Last used ${dayMonth(USED)}Remove`,
    `HelperDo the work · Made ${day} · Never usedRemove`,
    `LaptopEverything · Made ${day} · Never usedRemove`,
  ]);
  assert.match(m.view(), /A removed token stops working at once and cannot be brought back\./);
  assert.match(m.view(), /Looks at everything except access tokens and safety copies, and changes nothing\./);
  assert.match(m.view(), /Does everything except access tokens, the password, safety copies, sample data, an AI provider's address or key, adding a machine, and changing or dropping what the plan says\./);
  assert.match(m.view(), /Does everything you can do\./);
  assert.deepEqual(radios(m).map((n) => [props(n).value, props(n).checked]), [['read', true], ['operate', false], ['full', false]]);
  assert.equal(props(nameField(m)).maxLength, 60);
});

test('with no tokens it says so; a failed read shows the server\'s words and Try again reads again', async (t) => {
  let answer: () => Response | object = () => json(500, { error: 'The server is busy. Try again.' });
  const m = await screen(t, () => answer());
  await show(m);
  assert.deepEqual(alerts(m), ['The server is busy. Try again.Try again']);
  answer = () => [];
  await press(byText(m.box, 'button', 'Try again'));
  await m.settle();
  assert.deepEqual(alerts(m), []);
  assert.match(m.view(), /No access tokens yet\./);
});

test('making one sends { name, scope } once, however often it is pressed, and shows the token', async (t) => {
  const m = await screen(t);
  await show(m);
  let answer!: (reply: Response) => void;
  m.net.on('POST /api/tokens', () => new Promise<Response>((done) => { answer = done; }));
  await typeName(m, 'Script');
  await choose(radios(m)[1]);
  const form = () => props(find(m.box, (n) => n.nodeName === 'FORM')).onSubmit({ preventDefault() {} });
  await act(async () => { form(); form(); });
  await act(async () => { form(); });
  await act(async () => { answer(json(201, { id: 't9', token: SECRET, scope: 'operate' })); });
  await m.settle();
  assert.deepEqual(sent(m, 'POST').map((s) => s.body), [{ name: 'Script', scope: 'operate' }]);
  const field = tokenField(m)!;
  assert.equal(props(field).value, SECRET);
  assert.equal(props(field).readOnly, true);
  let selected = 0;
  props(field).onFocus({ currentTarget: { select: () => { selected++; } } });
  assert.equal(selected, 1);
  assert.match(m.view(), /Copy it now\. It cannot be shown again\./);
  assert.equal(props(nameField(m)).value, '');
  assert.equal(m.view().includes(SECRET), false, 'it is in the field only, not in a message');
  assert.equal([...store.values()].join().includes(SECRET), false);
});

test('Copy writes exactly the token, and a failed copy says so', async (t) => {
  const m = await screen(t);
  await show(m);
  m.net.on('POST /api/tokens', () => json(201, { id: 't9', token: SECRET, scope: 'read' }));
  await makeOne(m);
  const written: string[] = [];
  let fails = false;
  clipboard(t, async (s) => { if (fails) throw new Error('no'); written.push(s); });
  await press(byText(m.box, 'button', 'Copy'));
  await m.settle();
  assert.deepEqual(written, [SECRET]);
  assert.match(m.view(), /Copied\./);
  fails = true;
  await press(byText(m.box, 'button', 'Copy'));
  await m.settle();
  assert.match(m.view(), /Could not copy\. Select the line and copy it yourself\./);
  assert.equal(m.view().includes(SECRET), false);
});

test('the new token is gone after folding and unfolding, and after making another', async (t) => {
  const m = await screen(t);
  await show(m);
  m.net.on('POST /api/tokens', () => json(201, { id: 't9', token: SECRET, scope: 'read' }));
  await makeOne(m);
  assert.ok(page(m).includes(SECRET));
  await fold(m);
  assert.equal(page(m).includes(SECRET), false);
  await show(m);
  assert.equal(page(m).includes(SECRET), false);
  assert.equal([...store.values()].join().includes(SECRET), false);

  await makeOne(m);
  m.net.on('POST /api/tokens', () => json(429, { error: 'Not now.' }));
  await makeOne(m, 'Another');
  assert.deepEqual(alerts(m), ['Not now.']);
  assert.equal(props(tokenField(m)).value, SECRET, 'a refused attempt keeps the token not yet copied');

  const NEXT = 'vmt_A_SECOND_TOKEN_9876543210';
  m.net.on('POST /api/tokens', () => json(201, { id: 't10', token: NEXT, scope: 'read' }));
  await makeOne(m, 'Another');
  assert.equal(props(tokenField(m)).value, NEXT);
  assert.equal(page(m).includes(SECRET), false);
});

test('Remove sends one DELETE at once, moves the keyboard to the heading and drops the new token if it was that one', async (t) => {
  let list = LIST;
  const m = await screen(t, () => list);
  await show(m);
  m.net.on('POST /api/tokens', () => json(201, { id: 't2', token: SECRET, scope: 'read' }));
  await makeOne(m);
  m.net.on('DELETE /api/tokens/t2', () => { list = LIST.filter((x) => x.id !== 't2'); return { ok: true }; });
  const remove = find(m.box, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === 'Remove Helper');
  await press(remove);
  await m.settle();
  assert.deepEqual(sent(m, 'DELETE').map((s) => s.path), ['/api/tokens/t2']);
  const heading = byText(m.box, 'h2', 'Access tokens');
  assert.ok((document as any).activeElement === heading, 'the keyboard is on the heading');
  await until(() => rows(m)?.length === 2, 'the list without the removed token', { screen: m.box });
  assert.equal(page(m).includes(SECRET), false);
});

test('a refusal shows the server\'s words in the section and keeps what was typed', async (t) => {
  const m = await screen(t);
  await show(m);
  m.net.on('POST /api/tokens', () => json(400, { error: 'Give the token a name.' }));
  await typeName(m, '   ');
  await choose(radios(m)[2]);
  await submit(m);
  assert.deepEqual(alerts(m), ['Give the token a name.']);
  assert.equal(props(nameField(m)).value, '   ');
  assert.equal(props(radios(m)[2]).checked, true);
  m.net.on('DELETE /api/tokens/t1', () => json(503, { error: 'The server is busy.' }));
  await press(find(m.box, (n) => n.attributes['aria-label'] === 'Remove Nightly script'));
  await m.settle();
  assert.deepEqual(alerts(m), ['The server is busy.', 'Give the token a name.']);
});
