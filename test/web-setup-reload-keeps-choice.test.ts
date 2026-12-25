// "Add a project": the address follows the owner's choice, so that a reload shows the same project again. A reload is
// a second mount at the address the first one ended with, against the same server.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { useProjectSetup } = await import('../web/src/screens/setup/useProjectSetup.ts');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { SEND_LIMIT_MS } = await import('../web/src/lib/api.ts');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

interface Draft { id: string; name: string; setup_state: 'setting_up' | 'ready'; values: Record<string, unknown> }
const draft = (id: string, name: string): Draft => ({ id, name, setup_state: 'setting_up', values: { stage: 'development', name, repo_url: `/srv/${name.toLowerCase()}` } });
const GARDEN = draft('p2', 'Garden'); // the newest, so the first in the list
const RECIPES = draft('p1', 'Recipes');

/** Waits without `m.settle()`, which does not return while an answer is held back. */
const wait = (ms = 150) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

/** The server, which outlives the page. A route named in `holding` is answered when the test says so. */
function server(drafts: Draft[] = [GARDEN, RECIPES]) {
  return { projects: structuredClone(drafts), holding: new Set<string>(), answers: [] as (() => void)[] };
}
type Server = ReturnType<typeof server>;

async function open(t: TestContext, s: Server, at = '/setup') {
  const router = createMemoryRouter(
    [{ path: '/setup', element: createElement(SetupScreen) }, { path: '/now', element: createElement('p', null, 'The Now page') }],
    { initialEntries: ['/now', at], initialIndex: 1 },
  );
  const moves: string[] = [];
  router.subscribe((state) => { moves.push(state.historyAction); });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  const route = (key: string, answer: (body: any) => Response) => m.net.on(key, (body) => (s.holding.has(key)
    ? new Promise<Response>((r) => { s.answers.push(() => r(answer(body))); }) : answer(body)) as object);
  m.net.on('GET /api/projects', () => ({ projects: structuredClone(s.projects), choices: { machines: [{ value: 'm1', label: 'This laptop' }] } }));
  route('POST /api/projects', (body) => {
    const made = { id: 'new-id', name: 'New project', setup_state: 'setting_up' as const, values: { stage: 'development', ...body } };
    s.projects.unshift(made);
    return new Response(JSON.stringify(made), { status: 201, headers: { 'x-change-id': 'c1' } });
  });
  for (const id of ['p1', 'p2', 'new-id']) {
    route(`PATCH /api/projects/${id}`, (body) => {
      const p = s.projects.find((x) => x.id === id);
      if (!p) return json(404, { error: 'Gone.' });
      Object.assign(p.values, body);
      return new Response(JSON.stringify(p), { status: 200, headers: { 'x-change-id': 'c2' } });
    });
    route(`POST /api/projects/${id}/finish`, () => {
      s.projects.find((x) => x.id === id)!.setup_state = 'ready';
      return json(200, { id, setup_state: 'ready' });
    });
  }
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(true); });
  await m.settle();
  const address = () => router.state.location.pathname + router.state.location.search;
  /** Every change of the address replaced the entry: one step back is still the page before the setup. */
  const noEntryAdded = async () => {
    assert.deepEqual(moves.filter((a) => a !== 'REPLACE'), []);
    await act(async () => { await router.navigate(-1); });
    assert.equal(address(), '/now');
  };
  /** Leaves the page, as a reload does, and opens the address it ended with. */
  const reload = async () => {
    const last = address();
    await act(async () => show(false));
    return open(t, s, last);
  };
  return Object.assign(m, { router, address, noEntryAdded, reload, show: (on: boolean) => act(async () => show(on)) });
}

const nodes = (m: Mounted) => m.box.all() as Node_[];
const button = (m: Mounted, label: string) => nodes(m).find((n) => n.nodeName === 'BUTTON' && n.textContent === label);
const rows = (m: Mounted) => nodes(m).filter((n) => n.nodeName === 'LI' && /Continue/.test(n.textContent));
const row = (m: Mounted, name: string) => rows(m).find((r) => r.textContent.includes(name))!;
const click = async (m: Mounted, n: Node_ | undefined) => { await press(n); await wait(); };
const box = (m: Mounted, label: string) => {
  const l = find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent === label && 'for' in n.attributes);
  const c = l && find(m.box, (n) => n.attributes.id === l.attributes.for);
  assert.ok(c, `no control named "${label}"`);
  return c;
};
const value = (m: Mounted, label: string) => props(box(m, label)).value;
const type = async (m: Mounted, label: string, text: string) => { const c = box(m, label); await act(async () => props(c).onChange({ target: { value: text }, currentTarget: c })); };
const leave = async (m: Mounted, label: string) => { const c = box(m, label); await act(async () => props(c).onBlur({ target: c })); await wait(); };
const enter = async (m: Mounted, label: string, text: string) => { await type(m, label, text); await leave(m, label); };
const writes = (m: Mounted) => m.net.sent.filter((r) => r.method !== 'GET' && r.path.startsWith('/api/projects')).map((r) => [r.method, r.path, r.body]);
const answer = async (s: Server) => { s.holding.clear(); await act(async () => { s.answers.splice(0).forEach((f) => f()); }); await wait(); };

test('"Continue" on the older project: the address names it, and a reload opens it and saves to it', async (t) => {
  const first = await open(t, server());
  await click(first, byText(row(first, 'Recipes'), 'button', 'Continue'));
  assert.equal(first.address(), '/setup?project=p1');
  const m = await first.reload();
  assert.equal(value(m, 'Name'), 'Recipes');
  assert.equal(value(m, 'Where is the code?'), '/srv/recipes');
  await enter(m, 'Name', 'Cookbook');
  assert.deepEqual(writes(m), [['PATCH', '/api/projects/p1', { name: 'Cookbook' }]]);
  await m.noEntryAdded();
});

test('"Start another project", then a reload: the form is empty, both are listed, and nothing is made or changed', async (t) => {
  const first = await open(t, server());
  await click(first, button(first, 'Start another project'));
  assert.equal(first.address(), '/setup?project=new');
  assert.deepEqual(writes(first), []);
  const m = await first.reload();
  await act(async () => markStale('loops'));
  await wait();
  assert.equal(value(m, 'Where is the code?'), '');
  assert.equal(value(m, 'Name'), '');
  assert.equal(rows(m).length, 2);
  assert.ok(byText(row(m, 'Garden'), 'button', 'Continue') && byText(row(m, 'Recipes'), 'button', 'Continue'));
  assert.deepEqual(writes(m), []);
  await m.noEntryAdded();
});

test('after "Start another project" the first change names the new project, and a reload opens it', async (t) => {
  const first = await open(t, server());
  await click(first, button(first, 'Start another project'));
  await enter(first, 'Where is the code?', '/srv/second');
  assert.equal(first.address(), '/setup?project=new-id');
  const m = await first.reload();
  assert.equal(value(m, 'Where is the code?'), '/srv/second');
  await m.noEntryAdded();
});

test('from a link to the older project, "Continue" on the newer one and a reload opens the newer one', async (t) => {
  const first = await open(t, server(), '/setup?project=p1');
  assert.equal(value(first, 'Name'), 'Recipes');
  await click(first, byText(row(first, 'Garden'), 'button', 'Continue'));
  assert.equal(first.address(), '/setup?project=p2');
  const m = await first.reload();
  assert.equal(value(m, 'Name'), 'Garden');
  await m.noEntryAdded();
});

test('"Continue" on the open project names it and keeps what is typed', async (t) => {
  const m = await open(t, server());
  await type(m, 'Name', 'Half typed');
  await click(m, byText(row(m, 'Garden'), 'button', 'Continue'));
  assert.equal(m.address(), '/setup?project=p2');
  assert.equal(value(m, 'Name'), 'Half typed');
  assert.deepEqual(writes(m), []);
});

test('text typed and not saved stays in its box when the answer to the first change names the project', async (t) => {
  const s = server([]);
  const m = await open(t, s);
  s.holding.add('POST /api/projects');
  await enter(m, 'Where is the code?', '/srv/second');
  await type(m, 'Name', 'Half typed');
  assert.equal(m.address(), '/setup');
  await answer(s);
  assert.equal(m.address(), '/setup?project=new-id');
  assert.equal(value(m, 'Name'), 'Half typed');
  await m.noEntryAdded();
});

test('a first change answered after the owner went to Now leaves the page on Now', async (t) => {
  const s = server([]);
  const m = await open(t, s);
  s.holding.add('POST /api/projects');
  await enter(m, 'Where is the code?', '/srv/second');
  await act(async () => { await m.router.navigate('/now'); });
  await answer(s);
  assert.equal(s.projects.length, 1, 'the answer did come');
  assert.equal(m.address(), '/now');
  assert.match(m.view(), /The Now page/);
});

/** Ends the request that is being held without an answer: the whole time limit passes. */
async function giveUp(t: TestContext) {
  await act(async () => { t.mock.timers.tick(SEND_LIMIT_MS); });
  await act(async () => { t.mock.timers.tick(100); });
  for (let i = 0; i < 20; i++) await act(async () => { await new Promise<void>((r) => setImmediate(r)); });
}

for (const at of ['/setup', '/setup?project=new']) {
  test(`from ${at}: a project found again after a lost answer is named in the address`, async (t) => {
    const s = server([]);
    const m = await open(t, s, at);
    s.holding.add('POST /api/projects');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await type(m, 'Where is the code?', '/srv/second');
    const c = box(m, 'Where is the code?');
    await act(async () => props(c).onBlur({ target: c }));
    await giveUp(t);
    t.mock.timers.reset();
    await answer(s); // made after all
    await act(async () => markStale('loops'));
    await wait();
    await enter(m, 'Name', 'Second');
    assert.equal(m.address(), '/setup?project=new-id');
    assert.equal(writes(m).filter((w) => w[0] === 'POST').length, 1, 'no second project');
  });
}

test('a Finish without an answer that was done: the address asks for a new one, so a reload opens no other', async (t) => {
  const s = server();
  const first = await open(t, s, '/setup?project=p1');
  s.holding.add('POST /api/projects/p1/finish');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await act(async () => { await press(button(first, 'Finish')); });
  await giveUp(t);
  t.mock.timers.reset();
  await answer(s);
  await act(async () => markStale('loops'));
  await wait();
  assert.equal(first.address(), '/setup?project=new');
  const m = await first.reload();
  assert.equal(value(m, 'Where is the code?'), '');
  await m.noEntryAdded();
});

test('an ordinary Finish leaves the address alone', async (t) => {
  const m = await open(t, server(), '/setup?project=p1');
  await click(m, button(m, 'Finish'));
  assert.ok(button(m, 'Start the loop'));
  assert.equal(m.address(), '/setup?project=p1');
});

test('without a router, choosing and saving throw nothing', async (t) => {
  let setup!: ReturnType<typeof useProjectSetup>;
  function Probe() { setup = useProjectSetup(); return null; }
  const m = await mount(t, () => createElement(Probe));
  m.net.on('GET /api/projects', () => ({ projects: structuredClone([GARDEN]), choices: { machines: [] } }));
  m.net.on('POST /api/projects', () => ({ id: 'new-id', values: {} }));
  await act(async () => { markStale(); });
  await m.settle();
  assert.equal(setup.draftId, 'p2');
  await act(async () => { await setup.switchTo(null); });
  assert.equal(setup.draftId, null);
  let saved = false;
  await act(async () => { saved = await setup.change({ name: 'Second' }); });
  assert.equal(saved, true);
  assert.equal(setup.draftId, 'new-id');
});
