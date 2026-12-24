// "Add a project" with more than one project, when an answer is lost: a first save makes no second project, and a finish
// does not open another unfinished project by itself.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { SEND_LIMIT_MS } = await import('../web/src/lib/api.ts');
const { connection } = await import('../web/src/lib/connection.ts');
const { setMe } = await import('../web/src/lib/me.ts');

const PLAIN = 'VibMngr did not answer in time. It may still have been done, so look before you do it again.';
const ADDRESS = 'Where is the code?';
const LIST = 'GET /api/projects';
const MAKE = 'POST /api/projects';

interface Project { id: string; setup_state: 'setting_up' | 'ready'; values: Record<string, unknown> }
const project = (id: string, name: string): Project => ({ id, setup_state: 'setting_up', values: { name, repo_url: `/srv/${name.toLowerCase()}`, machine_id: 'm1', stage: 'maintained' } });
const RECIPES = project('p1', 'Recipes');
const GARDEN = project('p2', 'Garden');

const flush = async () => { for (let i = 0; i < 20; i++) await act(async () => { await new Promise<void>((r) => setImmediate(r)); }); };

/** The screen against a server that keeps what it is given, newest project first. A route in `holding` is not answered. */
async function page(t: TestContext, view: 'guided' | 'all', drafts: Project[]) {
  const server = { projects: structuredClone(drafts) };
  const holding = new Set<string>();
  let show: (on: boolean) => void = () => {};
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  connection.report(true);
  await act(async () => setMe(null));
  const m: Mounted = await mount(t, () => createElement(Later), { me: null });
  const route = (key: string, answer: (body: any) => object) => m.net.on(key, (body) => (holding.has(key) ? new Promise<Response>(() => {}) : answer(body)) as object);
  const make = (body: Record<string, unknown>) => {
    const made: Project = { id: 'new', setup_state: 'setting_up', values: { stage: 'development', ...body } };
    server.projects.unshift(made);
    return made;
  };
  route(LIST, () => ({
    projects: server.projects.map((p) => ({ ...structuredClone(p), name: p.values.name ?? 'New project' })),
    choices: { machines: [{ value: 'm1', label: 'This laptop' }] },
  }));
  m.net.on('GET /api/loops', () => ({
    loops: server.projects.filter((p) => p.setup_state === 'ready').map((p) => ({ project_id: p.id, name: p.values.name, setup_state: 'ready', state: 'setting_up', machine: 'This laptop' })),
  }));
  route(MAKE, (body) => structuredClone(make(body)));
  for (const id of ['p1', 'p2', 'new']) {
    const of = () => server.projects.find((p) => p.id === id)!;
    route(`PATCH /api/projects/${id}`, (body) => { Object.assign(of().values, body); return structuredClone(of()); });
    route(`POST /api/projects/${id}/finish`, () => { of().setup_state = 'ready'; return { id, setup_state: 'ready' }; });
  }
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: view }); show(true); });
  await m.settle();
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const tick = async (ms: number) => { await act(async () => { t.mock.timers.tick(ms); }); await flush(); };
  const giveUp = async () => { await tick(SEND_LIMIT_MS); await tick(100); };
  const tap = async (n: Node_ | undefined) => { await press(n); await flush(); await tick(100); };
  const writes = () => m.net.sent.filter((s) => s.method !== 'GET').map((s) => `${s.method} ${s.path}`);
  return Object.assign(m, { server, holding, make, tick, giveUp, tap, writes });
}
type Page = Awaited<ReturnType<typeof page>>;

function control(m: Mounted, label: string): Node_ {
  const l = find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent === label && 'for' in n.attributes);
  const c = l && find(m.box, (n) => n.attributes.id === l.attributes.for);
  assert.ok(c, `no control named "${label}"`);
  return c;
}
const value = (m: Mounted, label: string) => props(control(m, label)).value;
/** Types into a box and leaves it, which saves it in the one-page view. The guided steps save on "Next". */
async function enter(m: Page, view: 'guided' | 'all', text: string, label = ADDRESS) {
  const c = control(m, label);
  await act(async () => props(c).onChange({ target: { value: text }, currentTarget: c }));
  const again = control(m, label);
  await act(async () => props(again).onBlur({ target: again }));
  await flush();
  if (view === 'guided') await next(m);
}
async function next(m: Page) {
  const f = find(m.box, (n) => n.nodeName === 'FORM' && n.textContent.includes('Step '))!;
  await act(async () => props(f).onSubmit({ preventDefault() {} }));
  await flush();
}
const nodes = (m: Mounted) => m.box.all() as Node_[];
const row = (m: Mounted, name: string) => nodes(m).find((n) => n.nodeName === 'LI' && n.textContent.includes(name))!;
const pickUp = (m: Page, name: string) => m.tap(byText(row(m, name), 'button', 'Continue'));
const startAnother = (m: Page) => m.tap(byText(m.box, 'button', 'Start another project'));
const says = (m: Mounted, sentence: string) => {
  const all = nodes(m).filter((n) => n.attributes.role === 'alert').map((n) => n.textContent as string);
  assert.ok(all.some((a) => a.startsWith(sentence)), all.join('|') || 'no reason shown');
};

/** "Start another project", then a first save that gets no answer; `done` says whether the server made the project. */
async function lostFirstSave(t: TestContext, view: 'guided' | 'all', done: boolean) {
  const m = await page(t, view, [RECIPES]);
  await startAnother(m);
  m.holding.add(MAKE);
  await enter(m, view, '/srv/second');
  if (done) m.make({ repo_url: '/srv/second' });
  await m.giveUp();
  says(m, PLAIN);
  m.holding.delete(MAKE);
  return m;
}
const recipes = (m: Page) => m.server.projects.find((p) => p.id === 'p1');

for (const view of ['all', 'guided'] as const) {
  test(`${view}: a first save that was done but not answered: the next change goes to that project`, async (t) => {
    const m = await lostFirstSave(t, view, true);
    await enter(m, view, '/srv/again');
    await m.tick(100);
    assert.deepEqual(m.writes(), [MAKE, 'PATCH /api/projects/new']);
    assert.equal(m.server.projects.length, 2);
    assert.equal(m.server.projects[0]!.values.repo_url, '/srv/again');
    assert.deepEqual(recipes(m), RECIPES);
  });

  test(`${view}: a first save that was not done: the next change makes the one project`, async (t) => {
    const m = await lostFirstSave(t, view, false);
    await enter(m, view, '/srv/again');
    await m.tick(100);
    assert.deepEqual(m.writes(), [MAKE, MAKE]);
    assert.equal(m.server.projects.length, 2);
    assert.deepEqual(recipes(m), RECIPES);
  });

  test(`${view}: when the list cannot be read before the second try, nothing is written and the text stays`, async (t) => {
    const m = await lostFirstSave(t, view, true);
    m.holding.add(LIST);
    await enter(m, view, '/srv/again');
    await m.giveUp();
    assert.deepEqual(m.writes(), [MAKE]);
    says(m, PLAIN);
    assert.equal(value(m, ADDRESS), '/srv/again');
    await m.giveUp(); // the reading of the lists that the failed one asked for
  });

  test(`${view}: after the lost answer, "Continue" on the earlier project changes that one`, async (t) => {
    const m = await lostFirstSave(t, view, true);
    await pickUp(m, 'Recipes');
    await enter(m, view, '/srv/cooking');
    await m.tick(100);
    assert.deepEqual(m.writes(), [MAKE, 'PATCH /api/projects/p1']);
  });
}

/** Presses Finish; in the guided steps that is the last step's own button. */
async function finish(m: Page, view: 'guided' | 'all') {
  if (view === 'all') await m.tap(byText(m.box, 'button', 'Finish'));
  else {
    for (let i = 0; i < 20 && !byText(m.box, 'button', 'Finish'); i++) await next(m);
    await next(m);
    await m.tick(100);
  }
}
const FINISH = 'POST /api/projects/p2/finish';
const finishes = (m: Page) => m.writes().filter((w) => w === FINISH).length;

for (const view of ['all', 'guided'] as const) {
  test(`${view}: a finish that was done but not answered empties the form and opens no other project`, async (t) => {
    const m = await page(t, view, [GARDEN, RECIPES]);
    m.holding.add(FINISH);
    await finish(m, view);
    assert.equal(finishes(m), 1);
    m.server.projects[0]!.setup_state = 'ready';
    await m.giveUp();
    says(m, PLAIN);
    assert.equal(value(m, ADDRESS), '');
    assert.ok(byText(m.box, 'button', 'Go to the Start step'), m.view());
    assert.match(m.view(), /Projects still being set up/);
    assert.ok(byText(row(m, 'Recipes'), 'button', 'Continue'));
    assert.deepEqual(m.writes().filter((w) => w.includes('/p1')), []);
    await pickUp(m, 'Recipes');
    assert.equal(value(m, ADDRESS), '/srv/recipes');
  });

  test(`${view}: a finish that was not done keeps the project open, and Finish goes to it again`, async (t) => {
    const m = await page(t, view, [GARDEN, RECIPES]);
    m.holding.add(FINISH);
    await finish(m, view);
    await m.giveUp();
    says(m, PLAIN);
    if (view === 'all') assert.equal(value(m, ADDRESS), '/srv/garden');
    assert.match(row(m, 'Garden').textContent, /Open below/);
    m.holding.delete(FINISH);
    await finish(m, view);
    assert.equal(finishes(m), 2);
    assert.deepEqual(m.writes().filter((w) => w.includes('/p1')), []);
    assert.ok(byText(m.box, 'button', 'Start the loop'), m.view());
  });
}

test('the list that shows the project as set up before the time limit opens no other project either', async (t) => {
  const m = await page(t, 'all', [GARDEN, RECIPES]);
  m.holding.add(FINISH);
  await finish(m, 'all');
  m.server.projects[0]!.setup_state = 'ready';
  const { markStale } = await import('../web/src/lib/resource.ts');
  await act(async () => markStale('loops'));
  await flush();
  assert.equal(value(m, ADDRESS), '/srv/garden');
  await m.giveUp();
  assert.equal(value(m, ADDRESS), '');
});
