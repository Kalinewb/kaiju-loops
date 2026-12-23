// A card on Loops says when the project's other loops could not be read, and offers to read them again: a project must not
// look as if it had only its Build loop when the list is unknown. A list read once keeps its counts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { Mode } from '../shared/api.ts';
import type { LoopEntry, ProjectLoopEntry } from '../shared/loops.ts';
import { words } from '../shared/words.ts';

const { LoopsScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

const UNREAD = 'The other loops of this project could not be read.';
const PLAIN = 'The server is away just now.';
const TECH = 'database is locked (SQLITE_BUSY)';
const TWO_MORE = '2 more loops: 2 paused';

const card = (id: string, name: string): LoopEntry => ({ project_id: id, name, stage: 'development', setup_state: 'ready', state: 'running', engineers_max: 2, machine: 'Laptop', reason: words('loop_running') });
const other = (id: string, project: string): ProjectLoopEntry => ({
  id, project_id: project, name: 'Look after', job: 'maintain', wakes: 'always', wakes_arg: null, state: 'stopped',
  limits: { goal: 'steady', week_share: 50, engineers_max: 2, reserve_pct: 20 }, people: [], reason: words('loop_stopped_owner'),
});
const listOf = (project: string) => ({ loops: [other(`${project}-a`, project), other(`${project}-b`, project)] });
const failed = () => json(500, { error: PLAIN, tech: TECH });
const pause = () => act(async () => { await new Promise((r) => setTimeout(r, 120)); });

/** The Loops tab; `serve` says how each project's list of loops is answered. */
async function open(t: TestContext, projects: string[], serve: (m: Mounted) => void, mode: Mode = 'simple', wait = true) {
  const router = createMemoryRouter([{ path: '/loops', element: createElement(LoopsScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const m = await mount(t, () => createElement(RouterProvider, { router }));
  m.net.on('GET /api/loops', () => ({ loops: projects.map((p) => card(p, `Project ${p}`)) }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  serve(m);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }); await router.navigate('/loops'); });
  if (wait) await m.settle();
  else await pause();
  const of = (p: string) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === `loop-${p}`)!;
  return Object.assign(m, { of, reads: (p: string) => m.net.sent.filter((s) => s.path === `/api/projects/${p}/loops`).length });
}
const line = (box: Node_) => find(box, (n) => n.attributes.role === 'status' && n.textContent.includes(UNREAD));

test('only the card whose list failed says so, with the reason; the other shows its counts', async (t) => {
  const m = await open(t, ['p1', 'p2'], (m) => {
    m.net.on('GET /api/projects/p1/loops', () => json(500, { error: 'The server is busy.' }));
    m.net.on('GET /api/projects/p2/loops', () => listOf('p2'));
  });
  assert.ok(line(m.of('p1'))?.textContent.includes('The server is busy.'), m.view());
  assert.equal(find(m.of('p1'), (n) => n.attributes.role === 'alert'), undefined);
  assert.ok(!m.of('p1').textContent.includes('more loop'), m.view());
  assert.ok(m.of('p2').textContent.includes(TWO_MORE), m.view());
  assert.ok(!m.of('p2').textContent.includes(UNREAD), m.view());
});

for (const mode of ['simple', 'advanced'] as const) {
  test(`${mode}: a failure with both wordings shows its own first and the other one press away`, async (t) => {
    const m = await open(t, ['p1'], (m) => m.net.on('GET /api/projects/p1/loops', failed), mode);
    const [first, second, show] = mode === 'simple' ? [PLAIN, TECH, 'Show technical detail'] : [TECH, PLAIN, 'Show plain wording'];
    const said = line(m.of('p1'))!;
    assert.ok(said.textContent.includes(first), m.view());
    assert.ok(!said.textContent.includes(second), m.view());
    if (mode === 'simple') for (const hidden of ['SQLITE', '/api/', '500']) assert.ok(!said.textContent.includes(hidden), said.textContent);
    await press(byText(said, 'button', show));
    assert.ok(line(m.of('p1'))!.textContent.includes(second), m.view());
  });
}

test('Try again reads that list once, keeps the line while it runs and when it fails, and shows the counts when it works', async (t) => {
  let answer!: (r: Response) => void;
  const m = await open(t, ['p1', 'p2'], (m) => {
    m.net.on('GET /api/projects/p1/loops', failed);
    m.net.on('GET /api/projects/p2/loops', () => listOf('p2'));
  });
  const again = () => byText(m.of('p1'), 'button', 'Try again') as any;
  const [one, two] = [m.reads('p1'), m.reads('p2')];

  m.net.routes.set('GET /api/projects/p1/loops', () => new Promise<Response>((r) => { answer = r; }));
  await press(again());
  await pause();
  assert.equal(m.reads('p1'), one + 1);
  assert.ok(again().disabled || 'disabled' in again().attributes, 'the button waits');
  assert.ok(line(m.of('p1')), m.view());

  await act(async () => { answer(failed()); });
  await m.settle();
  assert.ok(line(m.of('p1')), m.view());
  assert.ok(!(again().disabled || 'disabled' in again().attributes), 'the button can be pressed again');

  m.net.on('GET /api/projects/p1/loops', () => listOf('p1'));
  await press(again());
  await m.settle();
  assert.equal(m.reads('p1'), one + 2);
  assert.equal(m.reads('p2'), two, 'the other list is not read');
  assert.equal(line(m.of('p1')), undefined, m.view());
  assert.ok(m.of('p1').textContent.includes(TWO_MORE), m.view());
});

test('a later read that fails keeps the counts and draws no line', async (t) => {
  let fail = false;
  const m = await open(t, ['p1'], (m) => m.net.on('GET /api/projects/p1/loops', () => (fail ? failed() : listOf('p1'))));
  const before = m.reads('p1');
  fail = true;
  await act(async () => { markStale('loops'); });
  await m.settle();
  assert.ok(m.reads('p1') > before, 'read again');
  assert.ok(m.of('p1').textContent.includes(TWO_MORE), m.view());
  assert.ok(!m.view().includes(UNREAD), m.view());
});

test('while the first read runs neither the line nor counts are drawn', async (t) => {
  let answer!: (r: Response) => void;
  const m = await open(t, ['p1'], (m) => m.net.routes.set('GET /api/projects/p1/loops', () => new Promise<Response>((r) => { answer = r; })), 'simple', false);
  assert.equal(m.reads('p1'), 1);
  assert.ok(!m.view().includes(UNREAD), m.view());
  assert.ok(!m.of('p1').textContent.includes('more loop'), m.view());
  await act(async () => { answer(json(200, listOf('p1'))); });
  await m.settle();
  assert.ok(m.of('p1').textContent.includes(TWO_MORE), m.view());
});

test('a list with only the Build loop draws nothing', async (t) => {
  const m = await open(t, ['p1'], (m) => m.net.on('GET /api/projects/p1/loops', () => ({ loops: [other('p1', 'p1')] })));
  assert.ok(!m.view().includes(UNREAD), m.view());
  assert.ok(!m.of('p1').textContent.includes('more loop'), m.view());
});

test('Open loop and Stop stay usable on the card whose list failed', async (t) => {
  const m = await open(t, ['p1'], (m) => m.net.on('GET /api/projects/p1/loops', failed));
  assert.ok(line(m.of('p1')), m.view());
  for (const [tag, label] of [['a', 'Open loop'], ['button', 'Stop']] as const) {
    const control = byText(m.of('p1'), tag, label) as any;
    assert.ok(control, label);
    assert.ok(!control.disabled && !('disabled' in control.attributes), label);
  }
});
