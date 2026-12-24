// A mode or setup view change, and the Undo of a mode change, say only what really happened: a refused or lost Undo
// never says it went back, and a choice without an answer ends at the limit with a reason.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, choose, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { Me } from '../shared/api.ts';

const { ViewPanel } = await import('../web/src/app/ViewPanel.tsx');
const { SetupViewSwitch } = await import('../web/src/components/SetupViewSwitch.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { SEND_LIMIT_MS } = await import('../web/src/lib/api.ts');
const { connection } = await import('../web/src/lib/connection.ts');
const { setMe } = await import('../web/src/lib/me.ts');

const PLAIN = 'VibMngr did not answer in time. It may still have been done, so look before you do it again.';
const TECH = 'no answer to the request within the time limit of 30 seconds; the server may have processed the request';
const OFFLINE = "Can't reach VibMngr right now. Check your connection, then try again.";
const REASON = 'That cannot be changed right now.';
const simple: Me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' };
const advanced: Me = { ...simple, mode: 'advanced' };

async function open(t: TestContext) {
  connection.report(true);
  const router = createMemoryRouter([{ path: '*', element: createElement(Fragment, null, createElement(ViewPanel, { onClose() {} }), createElement(SetupViewSwitch), createElement(ToastHost)) }]);
  const m = await mount(t, () => createElement(RouterProvider, { router }));
  await act(async () => setMe(simple));
  await m.settle();
  return m;
}

/** Lets promises and drawing run without moving the clock. */
const flush = async () => { for (let i = 0; i < 20; i++) await act(async () => { await new Promise<void>((r) => setImmediate(r)); }); };
const tick = async (t: TestContext, ms: number) => { await act(async () => { t.mock.timers.tick(ms); }); await flush(); };

const input = (m: Mounted, value: string) => find(m.box, (n) => n.nodeName === 'INPUT' && props(n).value === value)!;
const pick = async (m: Mounted, value: string) => { await choose(input(m, value)); await flush(); };
const tap = async (m: Mounted, label: string) => { await press(byText(m.box, 'button', label)); await flush(); };
const shows = (m: Mounted, mode: 'simple' | 'advanced') => {
  assert.equal(props(input(m, mode)).checked, true, `${mode} is shown`);
};
const messages = (m: Mounted) => (m.box.all() as Node_[]).filter((n) => (n.attributes.role === 'alert' || n.attributes.role === 'status') && !!find(n, (b) => b.attributes['aria-label'] === 'Dismiss'));
const said = (m: Mounted) => messages(m).map((n) => n.textContent.replace(/Show (technical detail|plain wording)/, '').replace(/(Undo|Try again)?×$/, ''));
const reads = (m: Mounted) => m.net.sent.filter((s) => s.method === 'GET' && s.path === '/api/me').length;

/** A PATCH that is answered only when the test says so. */
function hold(m: Mounted) {
  const answers: ((r: Response) => void)[] = [];
  m.net.on('PATCH /api/me/prefs', () => new Promise<Response>((r) => { answers.push(r); }));
  return answers;
}

test('a refused Undo says why, never "Back to Simple.", and Advanced stays', async (t) => {
  const m = await open(t);
  await pick(m, 'advanced');
  m.net.on('PATCH /api/me/prefs', () => json(409, { error: REASON }));
  await tap(m, 'Undo');
  assert.ok(said(m).includes(`Could not undo. ${REASON}`), said(m).join(' | '));
  assert.equal(m.view().includes('Back to Simple.'), false);
  assert.equal(byText(m.box, 'button', 'Try again'), undefined, 'a refusal would only be refused again');
  shows(m, 'advanced');
});

for (const [name, fail, reason] of [
  ['a dropped line', () => { throw new Error('the line is down'); }, OFFLINE],
  ['a server fault', () => json(500, { error: REASON }), REASON],
] as const) {
  test(`an Undo that fails with ${name} can be tried again`, async (t) => {
    const m = await open(t);
    await pick(m, 'advanced');
    m.net.on('PATCH /api/me/prefs', fail);
    await tap(m, 'Undo');
    assert.ok(said(m).includes(`Could not undo. ${reason}`), said(m).join(' | '));
    assert.equal(m.view().includes('Back to Simple.'), false);
    shows(m, 'advanced');
    m.net.on('PATCH /api/me/prefs', (b) => ({ ...advanced, ...b }));
    await tap(m, 'Try again');
    shows(m, 'simple');
    assert.ok(said(m).includes('Back to Simple.'));
  });
}

for (const [name, read, mode] of [
  ['says Advanced', () => advanced, 'advanced'],
  ['says Simple', () => simple, 'simple'],
  ['fails', () => json(500, { error: REASON }), 'simple'],
] as const) {
  test(`a mode change without an answer ends with a reason, and the read ${name}`, async (t) => {
    const m = await open(t);
    const answers = hold(m);
    m.net.on('GET /api/me', read);
    const before = reads(m);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await pick(m, 'advanced');
    shows(m, 'advanced');
    await tick(t, SEND_LIMIT_MS - 1);
    assert.deepEqual(said(m), []);
    await tick(t, 1);
    const reason = mode === 'advanced' ? TECH : PLAIN; // the message follows the mode that shows
    assert.deepEqual(said(m), [reason]);
    assert.equal(byText(m.box, 'button', 'Undo'), undefined);
    assert.equal(reads(m), before + 1);
    shows(m, mode);

    // The answer arrives after all: nothing changes.
    await act(async () => { answers[0]!(json(200, mode === 'simple' ? advanced : simple)); });
    await flush();
    await tick(t, 100);
    assert.deepEqual(said(m), [reason]);
    assert.equal(reads(m), before + 1);
    shows(m, mode);
  });
}

test('the reason does not wait for the read', async (t) => {
  const m = await open(t);
  hold(m);
  m.net.on('GET /api/me', () => new Promise<Response>(() => {}));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await pick(m, 'advanced');
  await tick(t, SEND_LIMIT_MS);
  assert.deepEqual(said(m), [PLAIN]);
  shows(m, 'simple');
});

test('an Undo without an answer ends with the plain sentence alone and reads again', async (t) => {
  const m = await open(t);
  await pick(m, 'advanced');
  await m.settle();
  hold(m);
  m.net.on('GET /api/me', () => simple);
  const before = reads(m);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await tap(m, 'Undo');
  await tick(t, SEND_LIMIT_MS);
  assert.ok(said(m).includes(PLAIN), said(m).join(' | '));
  assert.equal(m.view().includes('Back to Simple.'), false);
  assert.equal(m.view().includes('Could not undo.'), false);
  assert.equal(reads(m), before + 1);
  shows(m, 'simple');
});

test('the setup view ends the same way without an answer', async (t) => {
  const m = await open(t);
  hold(m);
  m.net.on('GET /api/me', () => simple);
  const before = reads(m);
  const checked = () => props(input(m, 'all')).checked;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await pick(m, 'all');
  assert.equal(checked(), true);
  await tick(t, SEND_LIMIT_MS);
  assert.deepEqual(said(m), [PLAIN]);
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
  assert.equal(reads(m), before + 1);
  assert.equal(checked(), false);
});
