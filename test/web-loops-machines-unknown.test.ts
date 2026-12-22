// A card on Loops says no machine has joined only when the list was read and is empty. Before that it says it is still
// looking, or that the list could not be read; and a machine that joined before Loops was opened is offered.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { Outlet, RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, eventSources, find, json, mount, press } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { LoopEntry } from '../shared/loops.ts';
import { words } from '../shared/words.ts';

const { LoopsScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { useProjectChoices } = await import('../web/src/lib/scope.ts');
const { openStream } = await import('../web/src/lib/stream.ts');
const { markStale } = await import('../web/src/lib/resource.ts');
const { setMe } = await import('../web/src/lib/me.ts');

const LOOKING = 'Looking for your machines…';
const UNREAD = 'The machines could not be read.';
const NONE_JOINED = 'No machine has joined yet. Add one, then choose it here.';
const NOT_CHOSEN = 'No machine is chosen for this project yet.';
const LAPTOP = { value: 'm1', label: 'This laptop' };

const waiting: LoopEntry = { project_id: 'p1', name: 'Notch', stage: 'development', setup_state: 'ready', state: 'setting_up', engineers_max: 2, machine: null, reason: words('loop_no_machine') };
const listed = (machines: typeof LAPTOP[]) => ({ projects: [], choices: { machines } });

/** The control with this label, or undefined. */
function control(box: Node_, label: string): Node_ | undefined {
  const l = find(box, (n) => n.nodeName === 'LABEL' && n.textContent === label && 'for' in n.attributes);
  return l && find(box, (n) => n.attributes.id === l.attributes.for);
}
const offered = (box: Node_) => (control(box, 'Runs on')?.all() as Node_[] | undefined)?.filter((n) => n.nodeName === 'OPTION').map((n) => n.textContent);
const withRole = (box: Node_, role: string, says: string) => find(box, (n) => n.attributes.role === role && n.textContent.includes(says));
const pause = () => act(async () => { await new Promise((r) => setTimeout(r, 120)); });

/** Mounts the app's routes away from them, puts the fake server in place, then opens `path`. */
async function start(t: TestContext, routes: Parameters<typeof createMemoryRouter>[0], serve: (m: Mounted) => void) {
  const router = createMemoryRouter(routes, { initialEntries: ['/elsewhere'] });
  const m = await mount(t, () => createElement(RouterProvider, { router }));
  serve(m);
  const go = async (path: string) => { await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); await router.navigate(path); }); };
  return Object.assign(m, { go });
}
const openLoops = (t: TestContext, serve: (m: Mounted) => void) => start(t, [{ path: '/loops', element: createElement(LoopsScreen) }, { path: '*', element: null }], serve);

test('while the machines are being read the card says it is looking, not that none has joined', async (t) => {
  let answer!: (r: Response) => void;
  const m = await openLoops(t, (m) => {
    m.net.on('GET /api/loops', () => ({ loops: [waiting] }));
    m.net.routes.set('GET /api/projects', () => new Promise<Response>((r) => { answer = r; }));
  });
  await m.go('/loops');
  await pause();
  assert.ok(m.view().includes(NOT_CHOSEN), m.view());
  assert.ok(withRole(m.box, 'status', LOOKING), m.view());
  assert.ok(!m.view().includes(NONE_JOINED), m.view());

  await act(async () => { answer(json(200, listed([LAPTOP]))); });
  await m.settle();
  assert.ok(!m.view().includes(LOOKING), m.view());
  assert.deepEqual(offered(m.box), ['Choose a machine', 'This laptop']);
});

test('a failed first read is said in the server\'s words, and Try again reads it again', async (t) => {
  let fail = true;
  const m = await openLoops(t, (m) => {
    m.net.on('GET /api/loops', () => ({ loops: [waiting] }));
    m.net.on('GET /api/projects', () => (fail ? json(500, { error: 'The server is busy.' }) : listed([LAPTOP])));
  });
  await m.go('/loops');
  await m.settle();
  assert.ok(m.view().includes(NOT_CHOSEN), m.view());
  const alert = withRole(m.box, 'alert', UNREAD);
  assert.ok(alert, m.view());
  assert.ok(alert.textContent.includes('The server is busy.'), m.view());
  assert.ok(!m.view().includes(NONE_JOINED), m.view());
  assert.ok(!m.view().includes(LOOKING), m.view());

  fail = false;
  await press(byText(m.box, 'button', 'Try again'));
  await m.settle();
  assert.ok(!m.view().includes(UNREAD), m.view());
  assert.deepEqual(offered(m.box), ['Choose a machine', 'This laptop']);
});

test('a list that was read and is empty says that none has joined', async (t) => {
  const m = await openLoops(t, (m) => {
    m.net.on('GET /api/loops', () => ({ loops: [waiting] }));
    m.net.on('GET /api/projects', () => listed([]));
  });
  await m.go('/loops');
  await m.settle();
  assert.ok(m.view().includes(NOT_CHOSEN), m.view());
  assert.ok(m.view().includes(NONE_JOINED), m.view());
});

test('a later read that fails keeps the machines on offer', async (t) => {
  let fail = false;
  const m = await openLoops(t, (m) => {
    m.net.on('GET /api/loops', () => ({ loops: [waiting] }));
    m.net.on('GET /api/projects', () => (fail ? json(500, { error: 'The server is busy.' }) : listed([LAPTOP])));
  });
  await m.go('/loops');
  await m.settle();
  fail = true;
  const before = m.net.sent.filter((s) => s.path === '/api/projects').length;
  await act(async () => { markStale('machines'); });
  await m.settle();
  assert.ok(m.net.sent.filter((s) => s.path === '/api/projects').length > before, 'read again');
  assert.deepEqual(offered(m.box), ['Choose a machine', 'This laptop']);
  assert.ok(!m.view().includes(UNREAD), m.view());
});

test('a card that has a machine shows none of these lines while the list is unknown', async (t) => {
  const m = await openLoops(t, (m) => {
    m.net.on('GET /api/loops', () => ({ loops: [{ ...waiting, machine: 'This laptop' }] }));
    m.net.on('GET /api/projects', () => json(500, { error: 'The server is busy.' }));
  });
  await m.go('/loops');
  await m.settle();
  assert.ok(m.view().includes('Runs on This laptop'), m.view());
  for (const line of [NOT_CHOSEN, LOOKING, UNREAD, NONE_JOINED, 'The server is busy.']) assert.ok(!m.view().includes(line), m.view());
});

/** Stands for the top bar: it stays on the page and reads the project list before any other screen does. */
function Bar() {
  useProjectChoices();
  return createElement(Outlet);
}

async function joinedBeforeOpening(t: TestContext, path: string, screen: () => React.ReactElement, serve: (m: Mounted, machines: () => typeof LAPTOP[]) => void) {
  let machines: typeof LAPTOP[] = [];
  const routes = [{ element: createElement(Bar), children: [{ path: '/home', element: null }, { path, element: createElement(screen) }] }, { path: '*', element: null }];
  const m = await start(t, routes, (m) => serve(m, () => machines));
  await m.go('/home');
  await act(async () => { openStream(); });
  await m.settle();
  assert.ok(m.net.sent.some((s) => s.path === '/api/projects'), 'the bar made its read');
  machines = [LAPTOP];
  await act(async () => { eventSources[0]!.onmessage!({ data: JSON.stringify({ topic: 'machines' }) }); });
  await pause();
  await m.settle();
  await m.go(path);
  await m.settle();
  return m;
}

test('a machine that joined before Loops was opened is offered under Runs on', async (t) => {
  const m = await joinedBeforeOpening(t, '/loops', LoopsScreen, (m, machines) => {
    m.net.on('GET /api/loops', () => ({ loops: [waiting] }));
    m.net.on('GET /api/projects', () => listed(machines()));
  });
  assert.deepEqual(offered(m.box), ['Choose a machine', 'This laptop'], m.view());
});

test('a machine that joined before Add a project was opened is offered there', async (t) => {
  const draft = { id: 'p2', name: 'Thing', setup_state: 'setting_up', values: { name: 'Thing' } };
  const m = await joinedBeforeOpening(t, '/setup', SetupScreen, (m, machines) => {
    m.net.on('GET /api/projects', () => ({ projects: [draft], choices: { machines: machines() } }));
  });
  assert.ok(offered(m.box)?.includes('This laptop'), m.view());
});
