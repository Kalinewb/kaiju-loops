// "Add a project": a save, Finish or "Start the loop" that gets no answer ends with a plain reason instead of waiting
// for ever. What was typed stays, and the lists are read again, as the request may have been done.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { Mode } from '../shared/api.ts';
import { words } from '../shared/words.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { SEND_LIMIT_MS } = await import('../web/src/lib/api.ts');
const { connection } = await import('../web/src/lib/connection.ts');
const { setMe } = await import('../web/src/lib/me.ts');

const PLAIN = 'VibMngr did not answer in time. It may still have been done, so look before you do it again.';
const TECH = 'no answer to the request within the time limit of 30 seconds; the server may have processed the request';
const NOTE = words('setting_not_saved').plain;
const ADDRESS = 'Where is the code?';
const FULL = { repo_url: 'https://github.com/someone/thing', name: 'Thing', machine_id: 'm1', stage: 'maintained' };
const PATCH = 'PATCH /api/projects/p2';
const FINISH = 'POST /api/projects/p2/finish';
const START = 'POST /api/loops/p2/start';

/** Lets promises and drawing run without moving the clock, which the tests move by hand. */
const flush = async () => { for (let i = 0; i < 20; i++) await act(async () => { await new Promise<void>((r) => setImmediate(r)); }); };

/**
 * The real screen against a server that keeps what it is given. A route named in `holding` is not answered until the
 * test says so. `exists` false: there is no project yet. The clock stands still once the page is there.
 */
async function page(t: TestContext, o: { view?: 'guided' | 'all'; exists?: boolean } = {}) {
  const view = o.view ?? 'all';
  const server = { exists: o.exists ?? true, ready: false, values: (o.exists === false ? {} : { ...FULL }) as Record<string, unknown> };
  const holding = new Set<string>();
  const answers: ((r: Response) => void)[] = [];
  let show: (on: boolean) => void = () => {};
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }, { path: '/now', element: createElement('p', null, 'The Now page') }], { initialEntries: ['/setup'] });
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  connection.report(true);
  await act(async () => setMe(null));
  const m: Mounted = await mount(t, () => createElement(Later), { me: null });
  const route = (key: string, answer: (body: any) => object) => m.net.on(key, (body) => (holding.has(key) ? new Promise<Response>((r) => { answers.push(r); }) : answer(body)) as object);
  m.net.on('GET /api/projects', () => ({
    projects: server.exists ? [{ id: 'p2', name: server.values.name, setup_state: server.ready ? 'ready' : 'setting_up', values: { ...server.values } }] : [],
    choices: { machines: [{ value: 'm1', label: 'This laptop' }] },
  }));
  m.net.on('GET /api/loops', () => ({ loops: server.ready ? [{ project_id: 'p2', name: server.values.name, setup_state: 'ready', state: 'setting_up', machine: 'This laptop' }] : [] }));
  route('POST /api/projects', (c) => { server.exists = true; Object.assign(server.values, c); return { id: 'p2', values: { ...server.values } }; });
  route(PATCH, (c) => { Object.assign(server.values, c); return { id: 'p2', values: { ...server.values } }; });
  route(FINISH, () => { server.ready = true; return { id: 'p2', setup_state: 'ready' }; });
  route(START, () => ({}));
  const me = (mode: Mode) => setMe({ user: { id: 'u', name: 'O' }, mode, setup: view });
  await act(async () => { me('simple'); show(true); });
  await m.settle();
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const tick = async (ms: number) => { await act(async () => { t.mock.timers.tick(ms); }); await flush(); };
  /** The whole limit, then the time in which the lists are told to read again. */
  const giveUp = async () => { await tick(SEND_LIMIT_MS); await tick(100); };
  const tap = async (n: Node_ | undefined) => { await press(n); await flush(); };
  const advanced = async () => { await act(async () => me('advanced')); await flush(); };
  const sent = (key: string) => m.net.sent.filter((s) => `${s.method} ${s.path}` === key).length;
  /** Gives the newest held answer. */
  const respond = async (body: unknown, headers: Record<string, string> = {}) => {
    await act(async () => { answers.at(-1)!(new Response(JSON.stringify(body), { status: 200, headers })); });
    await flush();
    await tick(100);
  };
  return Object.assign(m, { server, holding, tick, giveUp, tap, advanced, sent, respond });
}

function control(m: Mounted, label = 'Name'): Node_ {
  const l = find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent === label && 'for' in n.attributes);
  const c = l && find(m.box, (n) => n.attributes.id === l.attributes.for);
  assert.ok(c, `no control named "${label}"`);
  return c;
}
const note = (m: Mounted, label = 'Name') => {
  const id = control(m, label).attributes['aria-describedby'];
  return find(m.box, (n) => n.attributes.id === id)!.textContent as string;
};
/** Types into a box and leaves it, which saves it. */
async function enter(m: Mounted, text: string, label = 'Name') {
  const c = control(m, label);
  await act(async () => props(c).onChange({ target: { value: text }, currentTarget: c }));
  const again = control(m, label);
  await act(async () => props(again).onBlur({ target: again }));
  await flush();
}
const alerts = (m: Mounted) => (m.box.all() as Node_[]).filter((n) => n.attributes.role === 'alert');
/** One alert only, which starts with `sentence` (the button for the other wording follows it). */
const says = (m: Mounted, sentence: string) => {
  const all = alerts(m).map((n) => n.textContent as string);
  assert.equal(all.length, 1, all.join('|'));
  assert.ok(all[0]!.startsWith(sentence), all[0]);
};
const button = (m: Mounted, label: string) => byText(m.box, 'button', label);
const off = (m: Mounted, label: string) => 'disabled' in button(m, label)!.attributes;
const next = async (m: Mounted) => {
  const f = find(m.box, (n) => n.nodeName === 'FORM' && n.textContent.includes('Step '))!;
  await act(async () => props(f).onSubmit({ preventDefault() {} }));
  await flush();
};

test('all settings: a save without an answer ends the wait of Finish with the reason, and Finish works again', async (t) => {
  const m = await page(t);
  m.holding.add(PATCH);
  await enter(m, 'Better thing');
  await m.tap(button(m, 'Finish'));
  await m.tick(SEND_LIMIT_MS - 1);
  assert.match(m.view(), /Saving…/);
  assert.equal(m.sent(PATCH), 1);
  assert.equal(m.sent(FINISH), 0);
  assert.equal(alerts(m).length, 0);
  await m.tick(1);
  await m.tick(100);
  assert.equal(m.sent(FINISH), 0);
  assert.doesNotMatch(m.view(), /Saving…/);
  says(m, PLAIN);
  assert.equal(props(control(m)).value, 'Better thing');
  assert.ok(note(m).startsWith(NOTE), note(m));
  assert.ok(!off(m, 'Finish'));
  await m.advanced();
  says(m, TECH);

  m.holding.delete(PATCH);
  await m.tap(button(m, 'Finish'));
  await m.tick(100);
  assert.equal(m.sent(PATCH), 2);
  assert.equal(m.sent(FINISH), 1);
  assert.ok(button(m, 'Start the loop'), m.view());
});

for (const [mode, sentence] of [['simple', PLAIN], ['advanced', TECH]] as const) {
  test(`guided steps, ${mode}: Next stays on the step and says that no answer came`, async (t) => {
    const m = await page(t, { view: 'guided' });
    if (mode === 'advanced') await m.advanced();
    m.holding.add(PATCH);
    await enter(m, '/srv/thing', ADDRESS);
    await next(m);
    await m.giveUp();
    assert.match(m.view(), /Step 1 of/);
    says(m, sentence);
    assert.doesNotMatch(m.view(), /Check the connection/);
    assert.equal(props(control(m, ADDRESS)).value, '/srv/thing');
  });
}

test('a name that was saved after all is no longer marked once the list is read again', async (t) => {
  const m = await page(t);
  m.holding.add(PATCH);
  await enter(m, 'Better thing');
  m.server.values.name = 'Better thing';
  await m.giveUp();
  says(m, PLAIN);
  assert.equal(props(control(m)).value, 'Better thing');
  assert.ok(!note(m).startsWith(NOTE), note(m));
});

test('a first answer without a reply: the list is read again, and the draft it holds is the one changed next', async (t) => {
  const m = await page(t, { exists: false });
  m.holding.add('POST /api/projects');
  await enter(m, 'Better thing');
  Object.assign(m.server, { exists: true, values: { name: 'Better thing' } });
  const reads = m.sent('GET /api/projects');
  await m.giveUp();
  says(m, PLAIN);
  assert.ok(m.sent('GET /api/projects') > reads, 'read again');
  await enter(m, '/srv/thing', ADDRESS);
  assert.equal(m.sent(PATCH), 1);
  assert.equal(m.sent('POST /api/projects'), 1);
  await m.tick(100); // or the next test waits for ever for the lists to be told to read again
});

test('a finish without an answer: the reason, both lists read again, and the Start step is offered', async (t) => {
  const m = await page(t);
  m.holding.add(FINISH);
  await m.tap(button(m, 'Finish'));
  m.server.ready = true;
  const projects = m.sent('GET /api/projects');
  const loops = m.sent('GET /api/loops');
  await m.giveUp();
  says(m, PLAIN);
  assert.ok(m.sent('GET /api/projects') > projects);
  assert.ok(m.sent('GET /api/loops') > loops);
  assert.ok(button(m, 'Go to the Start step'), m.view());
});

test('"Start the loop" without an answer: the reason has the keyboard and the button works again', async (t) => {
  const m = await page(t);
  await m.tap(button(m, 'Finish'));
  await m.tick(100);
  m.holding.add(START);
  await m.tap(button(m, 'Start the loop'));
  assert.ok(off(m, 'Start the loop'));
  const loops = m.sent('GET /api/loops');
  await m.giveUp();
  says(m, PLAIN);
  assert.equal((document as any).activeElement, alerts(m)[0]);
  assert.ok(m.sent('GET /api/loops') > loops);
  assert.doesNotMatch(m.view(), /The Now page/);
  assert.ok(!off(m, 'Start the loop'));
  await m.tap(button(m, 'Start the loop'));
  assert.equal(m.sent(START), 2);
});

test('an answer just before the limit counts, with its Undo', async (t) => {
  const m = await page(t);
  m.holding.add(PATCH);
  await enter(m, 'Better thing');
  await m.tick(SEND_LIMIT_MS - 1);
  await m.respond({ id: 'p2', values: { ...FULL, name: 'Better thing' } }, { 'x-change-id': 'c1' });
  assert.match(m.view(), /Project details saved\./);
  assert.ok(button(m, 'Undo'));
  assert.equal(alerts(m).length, 0);
  assert.ok(!note(m).startsWith(NOTE), note(m));
});
