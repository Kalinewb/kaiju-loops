// "Add a project": Finish also waits for a suggestion that is still being saved ("Use this stage" saves outside the
// form), and on "All settings" a failed Finish brings its reason into sight.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { screenSettler } from './helpers/settle.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const FULL = { repo_url: 'https://github.com/someone/thing', name: 'Thing', machine_id: 'm1', stage: 'development' };
const FOUND = { tools: 'TypeScript', how_to_test: 'One command.', release: 'A script.', activity: 'Daily.', checks: [], stage: 'maintained', sensitive_areas: [] };
const REASON = 'That stage cannot be used.';
const NOT_READY = 'The project cannot be finished yet.';
const PATCH = 'PATCH /api/projects/p2';
const FINISH = 'POST /api/projects/p2/finish';
const STAGE = `${PATCH} {"stage":"maintained"}`;

/** Answers that are given when the test says so. null accepts. */
function holding() {
  const waiting: ((r: Response | Error | null) => void)[] = [];
  return {
    answer: () => new Promise<Response | Error | null>((give) => waiting.push(give)),
    held: () => waiting.length,
    give: (r: Response | Error | null = null) => act(async () => waiting.shift()!(r)),
  };
}

interface Options { view?: 'guided' | 'all'; finish?: () => Response | null }

async function page(t: TestContext, o: Options = {}) {
  const values: Record<string, unknown> = { ...FULL };
  const slow = holding();
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  await act(async () => setMe(null));
  const m: Mounted = await mount(t, () => createElement(Later), { me: null });
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p2', name: values.name, setup_state: 'setting_up', values: { ...values } }], choices: { machines: [{ value: 'm1', label: 'This laptop' }] } }));
  m.net.on('GET /api/projects/p2/start-talk', () => ({ state: 'none', idea: '', answered: [], questions: [], summary: null, failure: null, cost_usd: 0 }));
  m.net.on('GET /api/projects/p2/read', () => ({ state: 'done', found: FOUND, failure: null, cost_usd: 0 }));
  m.net.on('GET /api/projects/p2/checks', () => ({ static: [], full: [], timeout_s: 600 }));
  m.net.on(PATCH, async (change) => {
    const refused = await slow.answer();
    if (refused instanceof Error) throw refused;
    if (refused) return refused;
    Object.assign(values, change);
    return { id: 'p2', values: { ...values } };
  });
  m.net.on(FINISH, () => o.finish?.() ?? { id: 'p2', setup_state: 'ready' });
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: o.view ?? 'all' }); show(true); });
  await m.settle();
  const settle = screenSettler(m.box, { quietMs: 40, held: slow.held });
  /** What was written, in order. */
  const writes = () => m.net.sent.filter((s) => s.method !== 'GET' && s.path.startsWith('/api/projects')).map((s) => `${s.method} ${s.path}${s.method === 'PATCH' ? ` ${JSON.stringify(s.body)}` : ''}`);
  return Object.assign(m, { slow, writes, idle: settle });
}
type Page = Awaited<ReturnType<typeof page>>;

const nodes = (m: Mounted) => m.box.all() as Node_[];
const alerts = (m: Mounted) => nodes(m).filter((n) => n.attributes.role === 'alert');
const focused = (m: Mounted) => (m.box.ownerDocument as any).activeElement as Node_ | null;
const finished = (m: Mounted) => !!byText(m.box, 'button', 'Start the loop');
const button = (m: Mounted, label: string) => { const b = byText(m.box, 'button', label); assert.ok(b, `no ${label} button`); return b; };
const radio = (m: Mounted, v: string) => find(m.box, (n) => n.nodeName === 'INPUT' && props(n).type === 'radio' && props(n).value === v);

/** Presses Finish: the button of the page, or the submit of the guided form. */
async function pressFinish(m: Page, view: 'guided' | 'all') {
  if (view === 'all') await press(button(m, 'Finish'));
  else {
    const form = find(m.box, (n) => n.nodeName === 'FORM' && !!byText(n, 'button', 'Finish'))!;
    await act(async () => {
      // As the browser does: what listens on the way in comes first.
      for (let n = form.parentNode as Node_ | null; n && n.nodeType === 1; n = n.parentNode as Node_ | null) props(n)?.onSubmitCapture?.({});
      props(form).onSubmit({ preventDefault() {} });
    });
  }
}

/** The guided steps, gone through to the last one. */
async function toLastStep(m: Page) {
  for (let i = 0; i < 10 && !byText(m.box, 'button', 'Finish'); i++) {
    const form = find(m.box, (n) => n.nodeName === 'FORM' && !!byText(n, 'button', 'Next'))!;
    await act(async () => props(form).onSubmit({ preventDefault() {} }));
    await m.settle();
  }
  button(m, 'Finish');
}

async function suggestionThenFinish(t: TestContext, view: 'guided' | 'all') {
  const m = await page(t, { view });
  if (view === 'guided') await toLastStep(m);
  await press(button(m, 'Use this stage'));
  await pressFinish(m, view);
  await m.idle();
  assert.deepEqual(m.writes(), [STAGE]);
  return m;
}

for (const view of ['all', 'guided'] as const) {
  test(`${view}: the finish is sent once, after the suggestion is saved`, async (t) => {
    const m = await suggestionThenFinish(t, view);
    assert.ok(!finished(m));
    await m.slow.give();
    await m.idle();
    assert.deepEqual(m.writes(), [STAGE, FINISH]);
    assert.ok(finished(m), m.view());
  });
}

for (const [name, answer, reason] of [
  ['refused', () => json(400, { error: REASON, tech: 'stage: refused' }), REASON],
  ['not reaching the server', () => new TypeError('fetch failed'), 'Can\'t reach VibMngr right now.'],
] as const) {
  for (const view of ['all', 'guided'] as const) {
    test(`${view}: a suggestion ${name}: nothing is finished, one alert says why, the next press works`, async (t) => {
      const m = await suggestionThenFinish(t, view);
      await m.slow.give(answer());
      await m.idle();
      assert.deepEqual(m.writes(), [STAGE]);
      assert.ok(!finished(m));
      assert.equal(alerts(m).length, 1, m.view());
      assert.ok(alerts(m)[0]!.textContent.includes(reason), alerts(m)[0]!.textContent);
      if (view === 'all') assert.equal(focused(m), alerts(m)[0]);
      else assert.notEqual(focused(m), alerts(m)[0]);
      await pressFinish(m, view);
      await m.idle();
      assert.deepEqual(m.writes(), [STAGE, FINISH]);
      assert.ok(finished(m), m.view());
    });
  }
}

test('a save that begins during the wait is waited for, and a later success does not hide an earlier failure', async (t) => {
  const m = await suggestionThenFinish(t, 'all');
  await choose(radio(m, 'prototype'));
  await m.slow.give(json(400, { error: REASON, tech: 'stage: refused' }));
  await m.idle();
  assert.deepEqual(m.writes(), [STAGE, `${PATCH} {"stage":"prototype"}`]);
  await m.slow.give();
  await m.idle();
  assert.ok(!m.writes().includes(FINISH));
  assert.ok(!finished(m));
  assert.equal(alerts(m).length, 1, m.view());
  assert.ok(alerts(m)[0]!.textContent.startsWith(REASON));
});

test('a refused finish puts the keyboard on the alert and shows it, once for each press', async (t) => {
  const m = await page(t, { finish: () => json(409, { error: NOT_READY, tech: 'finish refused' }) });
  const proto = Object.getPrototypeOf(m.box);
  const before = proto.scrollIntoView;
  const scrolled: Node_[] = [];
  proto.scrollIntoView = function (this: Node_) { scrolled.push(this); };
  t.after(() => { proto.scrollIntoView = before; });
  for (const presses of [1, 2]) {
    await pressFinish(m, 'all');
    await m.idle();
    assert.equal(alerts(m).length, 1, m.view());
    assert.ok(alerts(m)[0]!.textContent.startsWith(NOT_READY));
    assert.equal(alerts(m)[0]!.attributes.tabindex, '-1');
    assert.equal(focused(m), alerts(m)[0]);
    assert.deepEqual(scrolled, Array(presses).fill(alerts(m)[0]));
  }
});

test('a refused change without a press on Finish moves nothing', async (t) => {
  const m = await page(t);
  await press(button(m, 'Use this stage'));
  const at = focused(m);
  await m.slow.give(json(400, { error: REASON, tech: 'stage: refused' }));
  await m.idle();
  assert.equal(alerts(m).length, 1, m.view());
  assert.equal(focused(m), at);
});

for (const view of ['all', 'guided'] as const) {
  test(`${view}: with nothing on its way the finish is sent at once`, async (t) => {
    const m = await page(t, { view });
    if (view === 'guided') await toLastStep(m);
    await pressFinish(m, view);
    assert.deepEqual(m.writes(), [FINISH]);
    await m.idle();
    assert.ok(finished(m), m.view());
  });
}

for (const view of ['all', 'guided'] as const) {
  test(`${view}: a suggestion refused while Finish still waits for the form holds the finish back`, async (t) => {
    const m = await page(t, { view });
    if (view === 'guided') await toLastStep(m);
    await press(button(m, 'Use this stage'));
    await choose(radio(m, 'prototype')); // a save of the form, on the guided view's last step too
    await pressFinish(m, view);
    await m.slow.give(json(400, { error: REASON, tech: 'stage: refused' })); // the suggestion, first
    await m.idle();
    await m.slow.give(); // then the form's save
    await m.idle();
    assert.ok(!m.writes().includes(FINISH), m.writes().join('\n'));
    assert.ok(!finished(m));
    assert.equal(alerts(m).length, 1, m.view());
    assert.ok(alerts(m)[0]!.textContent.startsWith(REASON), alerts(m)[0]!.textContent);
    await pressFinish(m, view);
    await m.idle();
    for (let i = 0; i < 3 && m.slow.held(); i++) { await m.slow.give(); await m.idle(); }
    assert.equal(m.writes().filter((w) => w === FINISH).length, 1, m.writes().join('\n'));
    assert.ok(finished(m), m.view());
  });
}
