// "Add a project": a reload after Finish shows the same Start step, and after Undo of a new project it stays on the
// empty form. A reload is a second mount at the address the first one ended with, against the same server.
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

const NOTE = { code: 'start_talk_not_asked', tech: 'setup finished while a start talk round was queued', plain: 'Your idea was not asked.' };

/** Waits without `m.settle()`, which does not return while an answer is held back. */
const wait = (ms = 150) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

/** The server, which outlives the page. A route named in `holding` is answered when the test says so. */
function server(drafts: Draft[] = [GARDEN, RECIPES]) {
  return {
    projects: structuredClone(drafts), holding: new Set<string>(), answers: [] as (() => void)[],
    /** Projects whose loop runs, and whether the list of loops can be read. */
    running: new Set<string>(), loopsFail: false, note: undefined as typeof NOTE | undefined,
  };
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
  route('GET /api/loops', () => (s.loopsFail ? json(500, { error: 'The list cannot be read.' }) : json(200, {
    loops: s.projects.map((p) => ({
      project_id: p.id, name: p.name, setup_state: p.setup_state, state: s.running.has(p.id) ? 'running' : 'setting_up',
      machine: { id: 'm1', name: 'This laptop' }, start_note: p.setup_state === 'ready' ? s.note : undefined,
    })),
  })));
  m.net.on('POST /api/undo/c1', () => { s.projects = s.projects.filter((p) => p.id !== 'new-id'); return {}; });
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
  if (s.holding.size) await wait(); else await m.settle();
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
  return Object.assign(m, { router, moves, address, noEntryAdded, reload, show: (on: boolean) => act(async () => show(on)) });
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

/** The Start step, and nothing of another project's form. */
function onStartStep(m: Mounted) {
  assert.ok(button(m, 'Start the loop'), m.view());
  assert.ok(!nodes(m).some((n) => n.nodeName === 'LABEL'), 'no form');
}
/** Which project the step is for: its name is in the sentence after "Start the loop". */
async function startsFor(m: Awaited<ReturnType<typeof open>>, id: string, name: string) {
  assert.deepEqual(m.moves.filter((a) => a !== 'REPLACE'), [], 'no entry added to the history so far');
  m.net.on(`POST /api/loops/${id}/start`, () => ({}));
  await click(m, button(m, 'Start the loop'));
  assert.ok(m.box.textContent.includes(`${name} is running.`), m.view());
}
const onForm = (m: Mounted, name: string) => {
  assert.ok(!button(m, 'Start the loop'), m.view());
  assert.equal(value(m, 'Name'), name);
};

for (const at of ['/setup', '/setup?project=p2']) {
  test(`Finish from ${at}, then a reload: the Start step of that project, and no other form while the loops are read`, async (t) => {
    const s = server();
    s.note = NOTE;
    const first = await open(t, s, at);
    await click(first, button(first, 'Finish'));
    assert.equal(first.address(), '/setup?project=p2');
    s.holding.add('GET /api/loops');
    const m = await first.reload();
    assert.match(m.view(), /Loading…/);
    assert.ok(!nodes(m).some((n) => n.nodeName === 'LABEL'), 'no form while waiting');
    assert.ok(!m.box.textContent.includes('Recipes'));
    await answer(s);
    onStartStep(m);
    assert.ok(m.box.textContent.includes(NOTE.plain));
    assert.deepEqual(writes(m), []);
    assert.equal(m.address(), '/setup?project=p2');
    await startsFor(m, 'p2', 'Garden');
  });
}

test('a reload on the Start step adds no entry to the history', async (t) => {
  const s = server();
  s.projects[1]!.setup_state = 'ready';
  const first = await open(t, s);
  await click(first, button(first, 'Go to the Start step'));
  const m = await first.reload();
  onStartStep(m);
  await m.noEntryAdded();
});

test("'Go to the Start step' names the project, and a reload shows that step again", async (t) => {
  const s = server();
  s.projects[1]!.setup_state = 'ready';
  const first = await open(t, s);
  await click(first, button(first, 'Go to the Start step'));
  assert.equal(first.address(), '/setup?project=p1');
  const m = await first.reload();
  onStartStep(m);
  assert.equal(m.address(), '/setup?project=p1');
  await startsFor(m, 'p1', 'Recipes');
});

for (const why of ['its loop runs', 'the list of loops fails']) {
  test(`a ready project, and ${why}: the newest unfinished project opens`, async (t) => {
    const s = server();
    s.projects[1]!.setup_state = 'ready';
    if (why === 'its loop runs') s.running.add('p1');
    else s.loopsFail = true;
    const m = await open(t, s, '/setup?project=p1');
    onForm(m, 'Garden');
    await m.noEntryAdded();
  });
}

test('a Start step opened by the address: a project that is being set up again gets its form back', async (t) => {
  const s = server();
  s.projects[1]!.setup_state = 'ready';
  const m = await open(t, s, '/setup?project=p1');
  onStartStep(m);
  s.projects[1]!.setup_state = 'setting_up';
  await act(async () => markStale('loops'));
  await wait();
  onForm(m, 'Recipes');
  await m.noEntryAdded();
});

test('a Start step opened by the address: a project that is gone leaves an empty form and asks for a new one', async (t) => {
  const s = server();
  s.projects[1]!.setup_state = 'ready';
  const m = await open(t, s, '/setup?project=p1');
  s.projects.splice(1, 1);
  await act(async () => markStale('loops'));
  await wait();
  onForm(m, '');
  assert.equal(m.address(), '/setup?project=new');
  await m.noEntryAdded();
});

test('Undo of a new project, then a reload: the form stays empty, and nothing is made or changed', async (t) => {
  const s = server();
  const first = await open(t, s);
  await click(first, button(first, 'Start another project'));
  await enter(first, 'Where is the code?', '/srv/second');
  assert.equal(first.address(), '/setup?project=new-id');
  await click(first, button(first, 'Undo'));
  assert.equal(s.projects.length, 2);
  assert.equal(first.address(), '/setup?project=new');
  const m = await first.reload();
  onForm(m, '');
  assert.equal(value(m, 'Where is the code?'), '');
  assert.deepEqual(writes(m), []);
  await m.noEntryAdded();
});

test('without a router, a draft that leaves the list throws nothing', async (t) => {
  let setup!: ReturnType<typeof useProjectSetup>;
  function Probe() { setup = useProjectSetup(); return null; }
  const m = await mount(t, () => createElement(Probe));
  let projects: Draft[] = [];
  m.net.on('GET /api/projects', () => ({ projects: structuredClone(projects), choices: { machines: [] } }));
  m.net.on('POST /api/projects', () => { projects = [draft('new-id', 'Second')]; return { id: 'new-id', values: {} }; });
  await act(async () => { markStale(); });
  await m.settle();
  await act(async () => { await setup.change({ name: 'Second' }); });
  await m.settle();
  assert.equal(setup.draftId, 'new-id');
  projects = [];
  await act(async () => { markStale(); });
  await m.settle();
  assert.equal(setup.draftId, null);
});
