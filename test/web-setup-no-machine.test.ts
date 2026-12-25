// "Add a project" says when no machine has joined, and its failures use the shared request: both wordings, the lost
// connection and the login that ran out are all told to the app.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, eventSources, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');
const { setMe } = await import('../web/src/lib/me.ts');
const { BAD_ANSWER, setUnauthorizedHandler } = await import('../web/src/lib/api.ts');
const { connection } = await import('../web/src/lib/connection.ts');

const LINE = 'No machine has joined yet. Add one on the Machines page, then choose it under "Runs on".';
const OFFLINE = "Can't reach VibMngr right now. Check your connection, then try again.";
const LAPTOP = { value: 'm1', label: 'This laptop' };

interface Opts {
  view?: 'guided' | 'all';
  mode?: 'simple' | 'advanced';
  machines?: () => { value: string; label: string }[];
  /** Replaces the answer to reading the list. */
  list?: () => Response | object;
  post?: () => Response | object;
}

async function page(t: TestContext, o: Opts = {}) {
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: () => void = () => {};
  function Later() { const [on, set] = useState(false); show = () => set(true); return on ? createElement(RouterProvider, { router }) : null; }
  const m = await mount(t, () => createElement(Later));
  t.after(() => connection.report(true));
  m.net.on('GET /api/projects', o.list ?? (() => ({ projects: [], choices: { machines: (o.machines ?? (() => [LAPTOP]))() } })));
  if (o.post) m.net.on('POST /api/projects', o.post);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: o.view ?? 'all' }); show(); });
  await m.settle();
  return m;
}

function control(box: Node_, label: string): Node_ {
  const l = find(box, (n) => n.nodeName === 'LABEL' && n.textContent === label && 'for' in n.attributes);
  const c = l && find(box, (n) => n.attributes.id === l.attributes.for);
  assert.ok(c, `no control named "${label}"`);
  return c;
}
const fill = async (m: Mounted, label: string, value: string) => {
  const c = control(m.box, label);
  await act(async () => props(c).onChange({ target: { value }, currentTarget: c }));
  await act(async () => props(c).onBlur({ target: c }));
  await m.settle();
};
const CODE = 'Where is the code?';
const writes = (m: Mounted) => m.net.sent.filter((s) => s.method !== 'GET').map((s) => [s.method, s.path]);
const alerts = (m: Mounted) => (m.box.all() as Node_[]).filter((n) => n.attributes.role === 'alert');
const alertText = (m: Mounted) => alerts(m).map((n) => n.textContent).join('|');
const made = () => new Response(JSON.stringify({ id: 'p9', values: {} }), { status: 201, headers: { 'x-change-id': 'c1' } });

for (const view of ['guided', 'all'] as const) {
  test(`${view}: with no machine the line and its link show, and the fields still work`, async (t) => {
    const m = await page(t, { view, machines: () => [], post: made });
    assert.ok(m.view().includes(LINE), m.view());
    const link = byText(m.box, 'a', 'Machines page');
    assert.ok(link, m.view());
    assert.equal(link.attributes.href, '/loops/machines');
    assert.match(link.attributes.class ?? '', /\bmin-h-target\b.*\bmin-w-target\b/);
    await fill(m, CODE, 'https://github.com/someone/thing');
    assert.deepEqual(writes(m), [['POST', '/api/projects']]);
    assert.equal(alerts(m).length, 0);
  });
}

test('no line while the list is loading', async (t) => {
  let answer: (r: object) => void = () => {};
  const held = new Promise<object>((r) => { answer = r; });
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: () => void = () => {};
  function Later() { const [on, set] = useState(false); show = () => set(true); return on ? createElement(RouterProvider, { router }) : null; }
  const m = await mount(t, () => createElement(Later));
  m.net.routes.set('GET /api/projects', () => held);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(); });
  assert.match(m.view(), /Add a project/);
  assert.ok(!m.view().includes('No machine has joined'), m.view());
  await act(async () => { answer({ projects: [], choices: { machines: [] } }); });
  await m.settle();
  assert.ok(m.view().includes(LINE), m.view());
});

test('no line after a failed first read', async (t) => {
  const m = await page(t, { list: () => json(500, { error: 'Something went wrong.' }) });
  assert.match(m.view(), /Something went wrong\./);
  assert.ok(!m.view().includes('No machine has joined'), m.view());
});

test('no line with one machine', async (t) => {
  const m = await page(t);
  assert.ok(control(m.box, 'Runs on'));
  assert.ok(!m.view().includes('No machine has joined'), m.view());
});

test('the line goes when a machine joins', async (t) => {
  let machines: (typeof LAPTOP)[] = [];
  const m = await page(t, { machines: () => machines });
  await act(async () => { openStream(); });
  assert.ok(m.view().includes(LINE), m.view());
  machines = [LAPTOP];
  await act(async () => { eventSources[0]!.onmessage!({ data: JSON.stringify({ topic: 'machines' }) }); });
  await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
  await m.settle();
  assert.ok(!m.view().includes('No machine has joined'), m.view());
});

const BOTH = { error: 'That address cannot be read.', tech: 'git ls-remote exited 128' };
for (const [mode, first, second, button] of [
  ['simple', BOTH.error, BOTH.tech, 'Show technical detail'],
  ['advanced', BOTH.tech, BOTH.error, 'Show plain wording'],
] as const) {
  test(`${mode}: a refusal with both wordings shows its own first and the other on a press`, async (t) => {
    const m = await page(t, { mode, post: () => json(400, BOTH) });
    await fill(m, CODE, 'https://github.com/someone/thing');
    assert.ok(alertText(m).includes(first), alertText(m));
    assert.ok(!alertText(m).includes(second), alertText(m));
    await press(byText(m.box, 'button', button));
    assert.ok(alertText(m).includes(second), alertText(m));
  });
}

test('a refusal with one wording shows the sentence and no button for detail', async (t) => {
  const m = await page(t, { mode: 'advanced', post: () => json(400, { error: 'That name is taken.' }) });
  await fill(m, CODE, 'https://github.com/someone/thing');
  assert.equal(alertText(m), 'That name is taken.');
  assert.ok(!find(alerts(m)[0]!, (n) => n.nodeName === 'BUTTON'));
});

for (const [name, reply] of [
  ['an empty reply', () => new Response('', { status: 201 })],
  ['a reply without an id', () => json(201, { values: {} })],
] as const) {
  test(`${name} to the first POST shows the bad-answer sentence, keeps no draft, and the next change posts again`, async (t) => {
    const m = await page(t, { post: reply });
    await fill(m, CODE, 'https://github.com/someone/thing');
    assert.equal(alertText(m), BAD_ANSWER);
    await fill(m, 'Name', 'Thing');
    assert.deepEqual(writes(m), [['POST', '/api/projects'], ['POST', '/api/projects']]);
  });
}

test('a dropped connection shows the offline sentence and tells the shared connection state', async (t) => {
  const m = await page(t, { post: () => { throw new TypeError('fetch failed'); } });
  assert.equal(connection.lost(), false);
  await fill(m, CODE, 'https://github.com/someone/thing');
  assert.equal(alertText(m), OFFLINE);
  assert.equal(connection.lost(), true);
});

test('a 401 calls the shared handler for a login that ran out', async (t) => {
  let ranOut = 0;
  setUnauthorizedHandler(() => { ranOut++; });
  t.after(() => setUnauthorizedHandler(() => {}));
  const m = await page(t, { post: () => json(401, { error: 'Log in to continue.' }) });
  await fill(m, CODE, 'https://github.com/someone/thing');
  assert.equal(ranOut, 1);
});
