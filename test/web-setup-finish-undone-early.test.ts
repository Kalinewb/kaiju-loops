// "Add a project": Undo of the finish leads back to the setup also before the list of loops has answered, and only from
// the Start step of that finish.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { words } from '../shared/words.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { useProjectSetup } = await import('../web/src/screens/setup/useProjectSetup.ts');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

const FULL = { repo_url: 'https://github.com/someone/thing', name: 'Thing', machine_id: 'm1', stage: 'maintained' };
const NOTE = { code: 'start_talk_not_asked', tech: 'setup finished while a start talk round was queued', plain: 'Your idea was not asked.' };
type View = 'guided' | 'all';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
/** Waits without `m.settle()`, which does not return while an answer is held back. */
const wait = () => act(async () => { await new Promise((r) => setTimeout(r, 150)); });

async function page(t: TestContext, view: View, other = false) {
  const server = {
    state: 'setting_up' as 'setting_up' | 'ready',
    /** How the list of loops answers: at once, not until released, or with a failure. */
    loops: 'answer' as 'answer' | 'hold' | 'fail',
    afterFinish: 'hold' as 'answer' | 'hold' | 'fail',
    undo: () => { server.state = 'setting_up'; return json(200, {}); },
  };
  const held: ((r: Response) => void)[] = [];
  const entry = (id: string, name: string, state: string) => ({ project_id: id, name, setup_state: state, state: 'setting_up', machine: { id: 'm1', name: 'This laptop' } });
  const loops = (state = server.state) => json(200, { loops: [entry('p2', 'Thing', state), ...(other ? [entry('p3', 'Other', 'ready')] : [])] });
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }, { path: '/now', element: null }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p2', name: 'Thing', setup_state: server.state, values: FULL }], choices: { machines: [{ value: 'm1', label: 'This laptop' }] } }));
  m.net.on('GET /api/loops', (() => server.loops === 'hold' ? new Promise<Response>((r) => held.push(r))
    : server.loops === 'fail' ? json(500, { error: 'Something went wrong.' }) : loops()) as () => Response);
  m.net.on('POST /api/projects/p2/finish', () => {
    server.state = 'ready';
    server.loops = server.afterFinish;
    return new Response(JSON.stringify({ id: 'p2', setup_state: 'ready', note: NOTE }), { status: 200, headers: { 'x-change-id': 'c2' } });
  });
  m.net.on('POST /api/undo/c2', () => server.undo());
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: view }); show(true); });
  await m.settle();
  /** Every held read answers now, saying `state`. */
  const release = async (state: 'setting_up' | 'ready') => {
    server.loops = 'answer';
    assert.ok(held.length > 0, 'a read was held back');
    await act(async () => { held.splice(0).forEach((r) => r(loops(state))); });
    await wait();
  };
  return { m, server, release };
}

const nodes = (m: Mounted) => m.box.all() as Node_[];
const button = (m: Mounted, text: string) => nodes(m).find((n) => n.nodeName === 'BUTTON' && n.textContent === text);
const click = async (m: Mounted, text: string) => { await act(async () => { await press(button(m, text)!); }); await wait(); };

async function finish(m: Mounted, view: View) {
  if (view === 'all') await click(m, 'Finish');
  else {
    for (let i = 0; i < 4; i++) {
      const f = find(m.box, (n) => n.nodeName === 'FORM')!;
      await act(async () => props(f).onSubmit({ preventDefault() {} }));
      await wait();
    }
  }
}

const focused = () => (globalThis as any).document.activeElement as Node_;
const heading = (m: Mounted) => find(m.box, (n) => n.nodeName === 'H1')!;
const noteShown = (m: Mounted) => nodes(m).some((n) => n.nodeName === 'P' && n.textContent.includes(NOTE.plain));
const onStartStep = (m: Mounted) => {
  assert.ok(button(m, 'Start the loop'));
  assert.ok(noteShown(m));
};
function backOnSetup(m: Mounted, view: View) {
  assert.equal(button(m, 'Start the loop'), undefined);
  assert.equal(noteShown(m), false);
  assert.ok(button(m, view === 'guided' ? 'Next' : 'Finish'));
  assert.ok(m.box.textContent.includes('You are still setting up Thing.'));
  assert.ok(nodes(m).some((n) => n.nodeName === 'INPUT' && (n as any).value === FULL.repo_url), "the project's values are there");
}

for (const view of ['guided', 'all'] as const) {
  test(`${view}: Undo before the list of loops has answered leads back; a late 'ready' does not bring the step again`, async (t) => {
    const { m, server, release } = await page(t, view);
    await finish(m, view);
    onStartStep(m);
    await click(m, 'Undo');
    backOnSetup(m, view);
    assert.ok(focused() === heading(m));
    const elsewhere = button(m, view === 'guided' ? 'Next' : 'Finish')!;
    elsewhere.focus();
    await release('ready');
    assert.equal(button(m, 'Start the loop'), undefined);
    assert.ok(focused() === elsewhere, 'the keyboard is not moved again');
    server.afterFinish = 'answer';
    await finish(m, view);
    onStartStep(m);
  });

  test(`${view}: Undo when the read of the list of loops failed leads back`, async (t) => {
    const { m, server } = await page(t, view);
    server.afterFinish = 'fail';
    await finish(m, view);
    onStartStep(m);
    await click(m, 'Undo');
    backOnSetup(m, view);
    assert.ok(focused() === heading(m));
  });

  test(`${view}: a refused Undo keeps the Start step`, async (t) => {
    const { m, server } = await page(t, view);
    server.undo = () => json(409, { error: 'This cannot be undone.' });
    await finish(m, view);
    await click(m, 'Undo');
    onStartStep(m);
    assert.equal(button(m, 'Try again'), undefined);
  });

  test(`${view}: an Undo that works on 'Try again' leads back`, async (t) => {
    const { m, server } = await page(t, view);
    const works = server.undo;
    server.undo = () => json(500, { error: 'Something went wrong.' });
    await finish(m, view);
    await click(m, 'Undo');
    onStartStep(m);
    server.undo = works;
    await click(m, 'Try again');
    backOnSetup(m, view);
    assert.ok(focused() === heading(m));
  });

  test(`${view}: an Undo pressed on another project's Start step leaves it alone`, async (t) => {
    const { m, server } = await page(t, view, true);
    server.afterFinish = 'answer';
    await finish(m, view);
    onStartStep(m);
    // Undone elsewhere: the list of loops takes the page back, and the message with Undo is still there.
    server.state = 'setting_up';
    await act(async () => { markStale(); });
    await wait();
    backOnSetup(m, view);
    await click(m, 'Go to the Start step');
    await click(m, 'Undo');
    assert.ok(button(m, 'Start the loop'));
    m.net.on('POST /api/loops/p3/start', () => ({}));
    await click(m, 'Start the loop');
    assert.ok(m.net.sent.some((r) => r.path === '/api/loops/p3/start'), "the step was still the other project's");
  });
}

test('finish without a draft says the shared words, in both wordings', async (t) => {
  let setup!: ReturnType<typeof useProjectSetup>;
  function Probe() { setup = useProjectSetup(); return null; }
  const m = await mount(t, () => createElement(Probe));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  await act(async () => { markStale(); });
  await m.settle();
  let answer: unknown;
  await act(async () => { answer = await setup.finish(); });
  assert.equal(answer, null);
  const said = words('project_nothing_to_finish');
  assert.deepEqual(setup.error, said);
  assert.equal(said.plain, 'Fill in where the code is and a name first.');
  assert.notEqual(said.tech, said.plain);
  assert.ok(!m.net.sent.some((r) => r.method === 'POST'));
});
