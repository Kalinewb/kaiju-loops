// Plan, Insights, Loops and the Loop page say which projects are sample data, as Now does: the line under the heading.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import type { ReactElement } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { SampleAnswer } from '../shared/sample.ts';

const { PlanScreen } = await import('../web/src/screens/plan/PlanScreen.tsx');
const { InsightsScreen } = await import('../web/src/screens/insights/InsightsScreen.tsx');
const { LoopsScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { LoopScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { markStale } = await import('../web/src/lib/resource.ts');
const { openStream } = await import('../web/src/lib/stream.ts');
const { SCOPE_KEY } = await import('../web/src/lib/scope.ts');
const { eventSources } = await import('./helpers/web-harness.ts');

const SAMPLES = [
  { id: 'sample-northwind-shop', name: 'Northwind Shop' },
  { id: 'sample-ledger-api', name: 'Ledger API' },
  { id: 'sample-pocket-notes', name: 'Pocket Notes' },
];
const ALL = 'Northwind Shop, Ledger API and Pocket Notes are sample data. They are made up. You can remove them on Now.';
const ONE = 'Northwind Shop is sample data. It is made up. You can remove it on Now.';
const THIS = 'This project is sample data. It is made up. You can remove it on Now.';
const UNKNOWN = 'It is not known whether this is sample data, because the check failed.';
const PRESENT: SampleAnswer = { present: true, projects: 3, list: SAMPLES };
const NONE: SampleAnswer = { present: false, projects: 0 };

type Screen = 'plan' | 'insights' | 'loops' | 'loop';
const SCREENS: Screen[] = ['plan', 'insights', 'loops', 'loop'];
const entry = (id: string, name: string) => ({
  project_id: id, name, stage: 'development', setup_state: 'ready', state: 'stopped', engineers_max: 2, machine: 'Laptop',
  reason: { code: 'x', tech: 'stopped', plain: 'Stopped: ready to start.' },
});

/** Draws one screen. `sample` answers GET /api/sample; `project` is the top bar's choice, or the Loop page's project. */
async function draw(t: TestContext, screen: Screen, sample: () => object | Promise<object>, project?: string, early?: (view: string) => void) {
  const element: ReactElement = createElement({ plan: PlanScreen, insights: InsightsScreen, loops: LoopsScreen, loop: LoopScreen }[screen]);
  const inLoop = screen === 'loop';
  const router = createMemoryRouter(
    [{ path: inLoop ? '/loop/:project' : '/page', element }, { path: '*', element: null }],
    { initialEntries: ['/elsewhere'] },
  );
  const m = await mount(t, () => createElement(RouterProvider, { router }), { saved: project && !inLoop ? { [SCOPE_KEY]: project } : {} });
  const choices = [...SAMPLES, { id: 'real', name: 'Notch' }];
  m.net.on('GET /api/projects', () => ({ projects: choices.map((p) => ({ id: p.id, values: { name: p.name } })), choices: { machines: [] } }));
  m.net.on('GET /api/loops', () => ({ loops: choices.map((p) => entry(p.id, p.name)) }));
  m.net.on('GET /api/sample', sample as () => object);
  openStream();
  await act(async () => { await router.navigate(inLoop ? `/loop/${project ?? SAMPLES[0]!.id}` : '/page'); });
  // What shows before every answer is in: a short wait, so the other reads have answered and been drawn.
  if (early) { await act(() => new Promise<void>((done) => setTimeout(done, 100))); early(m.view()); }
  await m.settle();
  return m;
}
const says = (m: { view: () => string }) => m.view().includes('sample data');

for (const screen of ['plan', 'insights'] as const) {
  test(`${screen}: all projects names the sample projects`, async (t) => {
    const m = await draw(t, screen, () => PRESENT);
    assert.ok(m.view().includes(ALL), m.view());
  });
  test(`${screen}: a chosen sample project says this project is sample data`, async (t) => {
    const m = await draw(t, screen, () => PRESENT, 'sample-ledger-api');
    assert.ok(m.view().includes(THIS), m.view());
    assert.equal(m.view().includes(ALL), false);
  });
  test(`${screen}: a chosen real project says nothing`, async (t) => {
    const m = await draw(t, screen, () => PRESENT, 'real');
    assert.ok(m.net.sent.some((s) => s.path === '/api/sample'), 'it asked');
    assert.equal(says(m), false);
  });
}

test('Loops names the sample projects, and one alone in the singular', async (t) => {
  const all = await draw(t, 'loops', () => PRESENT, 'real');
  assert.ok(all.view().includes(ALL), 'the top bar choice does not matter on Loops');
  const one = await draw(t, 'loops', () => ({ present: true, projects: 1, list: [SAMPLES[0]] }));
  assert.ok(one.view().includes(ONE), one.view());
});

test('the Loop page says it for a sample project', async (t) => {
  const m = await draw(t, 'loop', () => PRESENT, 'sample-pocket-notes');
  assert.ok(m.view().includes(THIS), m.view());
});

test('the Loop page says nothing for a real project', async (t) => {
  const m = await draw(t, 'loop', () => PRESENT, 'real');
  assert.ok(m.net.sent.some((s) => s.path === '/api/sample'), 'it asked');
  assert.equal(says(m), false);
});

for (const screen of SCREENS) {
  test(`${screen}: with no sample data nothing shows`, async (t) => {
    const m = await draw(t, screen, () => NONE);
    assert.equal(says(m), false);
  });
  test(`${screen}: while the answer is loading nothing shows`, async (t) => {
    let answer: (a: object) => void = () => {};
    const held = new Promise<object>((done) => { answer = done; });
    let seen: string | undefined;
    const m = await draw(t, screen, () => held, undefined, (view) => { seen = view; answer(PRESENT); });
    assert.ok(seen !== undefined && !seen.includes('sample data'), seen);
    assert.ok(says(m), 'the line comes once the answer is in');
  });
  test(`${screen}: a failed first read says so, and Check again reads again`, async (t) => {
    let down = true;
    const m = await draw(t, screen, () => (down ? json(500, { error: 'Something went wrong.' }) : PRESENT));
    assert.ok(m.view().includes(UNKNOWN), m.view());
    down = false;
    const reads = () => m.net.sent.filter((s) => s.path === '/api/sample').length;
    const before = reads();
    await press(byText(m.box as Node_, 'button', 'Check again'));
    await m.settle();
    assert.equal(reads(), before + 1);
    assert.equal(m.view().includes(UNKNOWN), false);
    assert.ok(m.view().includes(screen === 'loop' ? THIS : ALL), m.view());
  });
  test(`${screen}: after the sample data is removed the line goes`, async (t) => {
    let answer: SampleAnswer = PRESENT;
    const m = await draw(t, screen, () => answer);
    assert.ok(says(m), m.view());
    answer = NONE;
    await act(async () => { eventSources[0]!.onmessage!({ data: JSON.stringify({ topic: 'loops' }) }); });
    await m.settle();
    assert.equal(says(m), false);
  });
}

test('a failed later read keeps what was read before', async (t) => {
  let down = false;
  const m = await draw(t, 'loops', () => (down ? json(500, { error: 'Something went wrong.' }) : PRESENT));
  down = true;
  await act(async () => { markStale(); });
  await m.settle();
  assert.ok(m.view().includes(ALL));
  assert.equal(m.view().includes(UNKNOWN), false);
});
