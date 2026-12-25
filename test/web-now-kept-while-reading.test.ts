// While another project or a new day is read, Now keeps its place: the folds stay as they were left and Ask keeps its text
// and answer. Nothing of one project is ever shown as another's. The new answer is held back to look at the screen meanwhile.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, eventSources, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { NowAnswer } from '../shared/now.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');
const { SCOPE_KEY, setScope } = await import('../web/src/lib/scope.ts');

// A clock the test moves. `Date.now` stays real, so waiting for the screen still ends.
const Real = Date;
let clock = new Real(2026, 0, 15, 23, 59, 0).getTime();
class Moved extends Real {
  constructor(...a: unknown[]) { super(...((a.length ? a : [clock]) as [number])); }
  setHours(h: number, m = 0, s = 0, ms = 0) { return this.setTime(new Real(this.getFullYear(), this.getMonth(), this.getDate(), h, m, s, ms).getTime()); }
}
const DAY = new Real(2026, 0, 15).getTime();
const NEXT_DAY = new Real(2026, 0, 16).getTime();

const w = (tech: string, plain: string) => ({ tech, plain });
/** An answer whose card, figure, move and failing main line all carry `name`. */
const answer = (name: string, moves = 1): NowAnswer => ({
  projects: 2, since: DAY,
  cards: [{ id: `${name}-1`, stage: 'building', priority: 'high', title: `Card of ${name}`, projectName: name, status: w('building', 'Being built.') }],
  red: [{ projectName: name, status: w('main line red', `${name}: the tests fail on its main line.`), why: w('repair', 'A repair is on its way.') }],
  figures: { atWork: 0, engineers: 4, idle: w('idle', `Nothing is ready in ${name}.`), tests: { count: 0, cause: w('-', '-') }, slot: { count: 0, cause: w('-', '-') }, mergedToday: 0 },
  moves: Array.from({ length: moves }, (_, i) => ({ at: DAY + i, text: w(`${name} ${i}`, `Move ${i} of ${name}.`) })),
});
const EMPTY: NowAnswer = { ...answer('none', 0), projects: 0, cards: [], red: [] };

/** A route that answers only once `open` is called. */
function held<T>(value: () => T) {
  let open!: () => void;
  const wait = new Promise<void>((done) => { open = done; });
  return { open, route: async () => { await wait; return value() as object; } };
}
/** Lets the screen draw; `settle()` never returns while an answer is held. */
const draw = () => act(async () => { await new Promise<void>((done) => setTimeout(done, 40)); });

async function now(t: TestContext) {
  clock = new Real(2026, 0, 15, 23, 59, 0).getTime();
  globalThis.Date = Moved as DateConstructor;
  t.after(() => { globalThis.Date = Real; });
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  // The routes must be there before the screen's first read, so it is shown only when the test says so.
  let show: () => void = () => {};
  function Later() { const [on, set] = useState(false); show = () => set(true); return on ? createElement(RouterProvider, { router }) : null; }
  const m = await mount(t, () => createElement(Later), { saved: { [SCOPE_KEY]: 'a' } });
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'a', values: { name: 'Alpha' } }, { id: 'b', values: { name: 'Beta' } }] }));
  m.net.on(`GET /api/now?since=${DAY}&project=a`, () => answer('Alpha'));
  m.net.on(`GET /api/ask?q=waiting&since=${DAY}&project=a`, () => ({ q: 'waiting', lead: w('lead', 'The answer for Alpha.'), groups: [] }));
  m.net.on(`GET /api/ask?q=waiting&since=${DAY}&project=b`, () => ({ q: 'waiting', lead: w('lead', 'The answer for Beta.'), groups: [] }));
  const open = async () => { await act(async () => show()); };
  const choose = async (id: string) => { await act(async () => setScope(id)); await draw(); };
  return { ...m, open, choose };
}

const all = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
const fold = (box: Node_, title: string) => all(box, 'DETAILS').find((d) => find(d, (n) => n.nodeName === 'H2')!.textContent === title)!;
const summary = (d: Node_) => d.childNodes[0] as Node_;
const loading = (box: Node_) => (box.all() as Node_[]).filter((n) => n.attributes.role === 'status' && n.textContent === 'Loading…');
const OF_ALPHA = ['Card of Alpha', 'Alpha: the tests fail', 'Nothing is ready in Alpha', 'of Alpha.', 'Engineers at work', 'Being built.'];

test('another project: the open folds are the same ones, and nothing of the earlier project is drawn meanwhile', async (t) => {
  const m = await now(t);
  await m.open(); await m.settle();
  const ask = fold(m.box, 'Ask');
  const figures = fold(m.box, 'Figures');
  ask.attributes.open = ''; figures.attributes.open = '';
  assert.equal(summary(fold(m.box, "Team's moves")).textContent, "Team's moves 1");
  const beta = held(() => answer('Beta', 2));
  m.net.on(`GET /api/now?since=${DAY}&project=b`, beta.route);

  await m.choose('b');
  assert.equal(fold(m.box, 'Ask'), ask);
  assert.equal(fold(m.box, 'Figures'), figures);
  assert.deepEqual(all(m.box, 'DETAILS').map((d) => 'open' in d.attributes), [true, true, false]);
  for (const gone of OF_ALPHA) assert.equal(m.view().includes(gone), false, `${gone} is not drawn`);
  assert.equal(summary(fold(m.box, "Team's moves")).textContent, "Team's moves", 'no count');
  assert.equal(loading(m.box).length, 1);
  for (const title of ['Figures', "Team's moves"]) {
    const line = find(fold(m.box, title), (n) => n.nodeName === 'P' && n.textContent === 'Loading…')!;
    assert.ok(line, `${title} says it is loading`);
    assert.equal(line.attributes.role, undefined);
    assert.equal(line.attributes.class, 'text-mut');
  }
  assert.ok(m.view().includes('Needs you'));

  beta.open(); await m.settle();
  assert.equal(fold(m.box, 'Ask'), ask);
  assert.equal(fold(m.box, 'Figures'), figures);
  assert.deepEqual(all(m.box, 'DETAILS').map((d) => 'open' in d.attributes), [true, true, false]);
  assert.match(m.view(), /Card of Beta/);
  assert.match(figures.textContent, /Nothing is ready in Beta/);
  assert.equal(summary(fold(m.box, "Team's moves")).textContent, "Team's moves 2");
  assert.equal(loading(m.box).length, 0);
});

test('what was typed in Ask and the open answer under it stay', async (t) => {
  const m = await now(t);
  await m.open(); await m.settle();
  const input = find(m.box, (n) => n.nodeName === 'INPUT')!;
  await act(async () => props(input).onChange({ target: { value: 'half an idea' } }));
  await press(byText(m.box, 'button', 'Why is it waiting?'));
  await m.settle();
  assert.match(m.view(), /The answer for Alpha\./);
  const beta = held(() => answer('Beta'));
  m.net.on(`GET /api/now?since=${DAY}&project=b`, beta.route);

  await m.choose('b');
  assert.equal(find(m.box, (n) => n.nodeName === 'INPUT'), input);
  assert.equal(props(input).value, 'half an idea');
  assert.match(m.view(), /The answer for Beta\./);
  beta.open(); await m.settle();
  assert.equal(props(input).value, 'half an idea');
  assert.match(m.view(), /The answer for Beta\./);
});

test('a new day: the board and the figures stay until the new answer arrives, and Ask asks for the new day at once', async (t) => {
  const m = await now(t);
  await m.open(); await m.settle();
  openStream();
  await press(byText(m.box, 'button', 'Why is it waiting?'));
  await m.settle();
  const figures = fold(m.box, 'Figures');
  figures.attributes.open = '';
  const tomorrow = held(() => answer('Tomorrow', 2));
  m.net.on(`GET /api/now?since=${NEXT_DAY}&project=a`, tomorrow.route);
  m.net.on(`GET /api/ask?q=waiting&since=${NEXT_DAY}&project=a`, () => ({ q: 'waiting', lead: w('lead', 'The answer for the new day.'), groups: [] }));

  clock = NEXT_DAY + 1000;
  await act(async () => { eventSources[0]!.onmessage!({ data: JSON.stringify({ topic: 'tasks' }) }); });
  await draw();
  assert.ok(m.net.sent.some((s) => s.path === `/api/now?since=${NEXT_DAY}&project=a`), 'the new day is asked for');
  assert.ok(m.net.sent.some((s) => s.path === `/api/ask?q=waiting&since=${NEXT_DAY}&project=a`));
  assert.match(m.view(), /Card of Alpha/);
  assert.match(figures.textContent, /Nothing is ready in Alpha/);
  assert.equal(fold(m.box, 'Figures'), figures);
  assert.equal(loading(m.box).length, 0);

  tomorrow.open(); await m.settle();
  assert.match(m.view(), /Card of Tomorrow/);
  assert.match(figures.textContent, /Nothing is ready in Tomorrow/);
  assert.equal(m.view().includes('Card of Alpha'), false);
  assert.equal(fold(m.box, 'Figures'), figures);
});

test('a failed read of the other project says why, keeps the folds, and a good second read fills them', async (t) => {
  const m = await now(t);
  await m.open(); await m.settle();
  const figures = fold(m.box, 'Figures');
  figures.attributes.open = '';
  let fails = true;
  m.net.on(`GET /api/now?since=${DAY}&project=b`, () => (fails ? json(500, { error: 'The server could not read it.' }) : answer('Beta')));

  await act(async () => setScope('b')); await m.settle();
  const alert = find(m.box, (n) => n.attributes.role === 'alert')!;
  assert.match(alert.textContent, /The server could not read it\./);
  assert.ok(byText(alert, 'button', 'Try again'));
  assert.equal(fold(m.box, 'Figures'), figures);
  assert.equal(all(m.box, 'DETAILS').length, 3);
  assert.equal(m.view().includes('Card of Alpha'), false);
  assert.equal(m.view().includes('Loading…'), false, 'nothing claims to be loading after the read has failed');

  fails = false;
  await press(byText(m.box, 'button', 'Try again'));
  await m.settle();
  assert.equal(fold(m.box, 'Figures'), figures);
  assert.equal('open' in figures.attributes, true);
  assert.match(figures.textContent, /Nothing is ready in Beta/);
  assert.match(m.view(), /Card of Beta/);
});

test('the first read of the page shows only "Loading…"', async (t) => {
  const m = await now(t);
  const first = held(() => answer('Alpha'));
  m.net.on(`GET /api/now?since=${DAY}&project=a`, first.route);
  await m.open(); await draw();
  assert.equal(m.view(), 'NowLoading…');
  first.open(); await m.settle();
  assert.match(m.view(), /Card of Alpha/);
});

test('a project whose answer has no projects shows the empty page', async (t) => {
  const m = await now(t);
  await m.open(); await m.settle();
  m.net.on(`GET /api/now?since=${DAY}&project=b`, () => EMPTY);
  await act(async () => setScope('b')); await m.settle();
  assert.equal(all(m.box, 'DETAILS').length, 0);
  assert.equal(m.view().includes('Needs you'), false);
  assert.equal(m.view().includes('Loading…'), false);
  assert.match(m.view(), /Fill with sample data/);

  // And from the empty page to a project not read yet: only "Loading…", as on the first read.
  const all2 = held(() => answer('Alpha'));
  m.net.on(`GET /api/now?since=${DAY}`, all2.route);
  await m.choose('all');
  assert.equal(m.view(), 'NowLoading…');
  all2.open(); await m.settle();
});
