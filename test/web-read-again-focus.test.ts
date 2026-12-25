// After 'Try again' or 'Check again' works, the button leaves the page. The keyboard it had goes to the heading of what was
// read, and one that is elsewhere stays there. The answers are held back, so "during the read" is seen.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import type { TestContext } from 'node:test';
import { MemoryRouter, RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, json, mount, press } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { AccessTokens } = await import('../web/src/screens/account/AccessTokens.tsx');
const { MyPresets } = await import('../web/src/screens/loop/MyPresets.tsx');
const { ProjectLoops } = await import('../web/src/screens/loop/ProjectLoops.tsx');
const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { SampleNote } = await import('../web/src/components/SampleNote.tsx');
const { PlanScreen } = await import('../web/src/screens/plan/PlanScreen.tsx');
const { Page } = await import('../web/src/screens/Page.tsx');
const { ProvidersScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { LoadState } = await import('../web/src/components/LoadState.tsx');
const { SidePanel } = await import('../web/src/components/SidePanel.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale, useResource } = await import('../web/src/lib/resource.ts');

const why = () => json(500, { error: 'It failed.', tech: 'tech: it failed' });
const reason = { code: 'loop_stopped_owner', tech: 't', plain: 'Stopped by you.' };
const loop = (id: string, name: string) => ({ id, project_id: 'p1', name, job: 'build', wakes: 'always', wakes_arg: null, state: 'stopped', limits: { goal: 'steady', week_share: 50, engineers_max: 2, reserve_pct: 20 }, people: [], reason });
const nowAnswer = { projects: 1, since: 0, cards: [], red: [], moves: [], figures: { atWork: 0, engineers: 0, idle: { tech: 'n', plain: 'N.' }, tests: { count: 0, cause: { tech: 'n', plain: 'N.' } }, slot: { count: 0, cause: { tech: 'n', plain: 'N.' } }, mergedToday: 0 } };

const all = (m: Mounted) => m.box.all() as Node_[];
const focused = (m: Mounted) => (m.box.ownerDocument as any).activeElement as Node_;
const heading = (m: Mounted, tag: string, words: string) => byText(m.box, tag, words)!;
const put = (n: Node_) => (n as any).focus();
const tick = () => act(() => new Promise<void>((done) => setTimeout(done, 20)));

/** As in a browser: what has the keyboard loses it to the page body when it leaves the page. The harness keeps it. */
function loseKeyboardWithNode(t: TestContext, doc: any) {
  let at: Node_ | null = doc.activeElement;
  Object.defineProperty(doc, 'activeElement', { configurable: true, get: () => (at?.isConnected ? at : doc.body), set: (n) => { at = n; } });
  t.after(() => Object.defineProperty(doc, 'activeElement', { configurable: true, writable: true, enumerable: true, value: null }));
}

interface Subject {
  draw: () => ReturnType<typeof createElement>;
  /** Every read the button sends, with its good answer. */
  reads: Record<string, unknown>;
  /** Good answers the screen needs from the start. */
  also?: Record<string, unknown>;
  /** Pressed first, where the part is folded. */
  open?: string[];
}

/** The subject with its first read failed, and the answers of the next ones held back until `answer` is called. */
async function failed(t: TestContext, s: Subject) {
  let show = (_on: boolean) => {};
  // Drawn only once the answers are in place, so the first read gets them.
  function Later() {
    const [on, set] = useState(false);
    show = set;
    return on ? s.draw() : null;
  }
  const m = await mount(t, () => createElement(Later));
  loseKeyboardWithNode(t, m.box.ownerDocument);
  const held: { url: string; done: (r: Response) => void }[] = [];
  let hold = false;
  for (const [url, good] of Object.entries(s.also ?? {})) m.net.on(`GET ${url}`, () => good as object);
  for (const url of Object.keys(s.reads)) {
    m.net.on(`GET ${url}`, () => (hold ? new Promise<Response>((done) => { held.push({ url, done }); }) : why()) as Response);
  }
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }); show(true); });
  await tick();
  for (const label of s.open ?? []) { await press(byText(m.box, 'button', label)); await tick(); }
  hold = true;
  const answer = async (good = true) => {
    await act(async () => { held.splice(0).forEach(({ url, done }) => done(good ? json(200, s.reads[url]) : why())); });
    await tick();
    await tick();
  };
  return { m, answer, leave: async () => { await act(async () => show(false)); await tick(); } };
}

const routed = (child: ReturnType<typeof createElement>) => () => createElement(MemoryRouter, { children: child });
const tokens: Subject = { draw: routed(createElement(AccessTokens)), reads: { '/api/tokens': [] }, open: ['Show access tokens'] };
const plan: Subject = { draw: routed(createElement(PlanScreen)), reads: { '/api/plan': { goals: [], ideas: [], projects: [] }, '/api/queue': { tasks: [] } } };

const PLACES: { name: string; s: Subject; button: string; tag: string; words: string }[] = [
  { name: 'a section with LoadState', s: tokens, button: 'Try again', tag: 'h2', words: 'Access tokens' },
  { name: 'a whole page with LoadState', s: plan, button: 'Try again', tag: 'h1', words: 'Plan' },
  { name: 'my presets', s: { draw: routed(createElement(MyPresets, { project: 'p1' })), reads: { '/api/presets': { presets: [] } } }, button: 'Check again', tag: 'h2', words: 'Your own presets' },
  {
    name: 'the sample data line on Now', button: 'Check again', tag: 'h1', words: 'Now',
    s: {
      draw: () => createElement(RouterProvider, { router: createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] }) }),
      reads: { '/api/sample': { present: true } }, also: { [`/api/now?since=${new Date().setHours(0, 0, 0, 0)}`]: nowAnswer },
    },
  },
  { name: 'the sample data note on a page', s: { draw: routed(createElement(Page, { title: 'Insights', children: createElement(SampleNote, {}) })), reads: { '/api/sample': { present: true, list: [{ id: 'p1', name: 'Notch' }] } } }, button: 'Check again', tag: 'h1', words: 'Insights' },
  { name: "the project's loops", s: { draw: routed(createElement(ProjectLoops, { project: 'p1', ready: true })), reads: { '/api/projects/p1/loops': { loops: [loop('p1', 'Build')] } } }, button: 'Read the loops again', tag: 'h2', words: 'Loops' },
  {
    name: 'the people of an added loop', button: 'Read the people again', tag: 'h4', words: 'Who is in "Care"',
    s: {
      draw: routed(createElement(ProjectLoops, { project: 'p1', ready: true })), reads: { '/api/project-loops/l2/people': { people: [] } },
      also: { '/api/projects/p1/loops': { loops: [loop('p1', 'Build'), loop('l2', 'Care')] } }, open: ['People: Care'],
    },
  },
];

for (const p of PLACES) {
  test(`${p.name}: after a good read the keyboard is on the heading`, async (t) => {
    const s = await failed(t, p.s);
    await press(byText(s.m.box, 'button', p.button));
    await s.answer();
    assert.equal(byText(s.m.box, 'button', p.button), undefined);
    const to = heading(s.m, p.tag, p.words);
    assert.ok(to, 'the heading is drawn');
    assert.ok(focused(s.m) === to, `the keyboard is on ${focused(s.m).nodeName} "${focused(s.m).textContent}"`);
    assert.equal(to.attributes.tabindex, '-1');
  });
}

test('a page whose read worked at once has a heading without tabindex', async (t) => {
  const m = await mount(t, routed(createElement(PlanScreen)));
  assert.equal('tabindex' in heading(m, 'h1', 'Plan').attributes, false);
});

test('after another failure the keyboard is still on the button', async (t) => {
  const s = await failed(t, tokens);
  const button = byText(s.m.box, 'button', 'Try again')!;
  await press(button);
  await s.answer(false);
  assert.ok(focused(s.m) === button);
});

test('a keyboard put on another control during the read stays there', async (t) => {
  const s = await failed(t, tokens);
  await press(byText(s.m.box, 'button', 'Try again'));
  const other = byText(s.m.box, 'button', 'Hide access tokens')!;
  put(other);
  await s.answer();
  assert.ok(focused(s.m) === other);
});

test('a screen that places the keyboard itself keeps its own place', async (t) => {
  const path = '/api/providers/or/models';
  const provider = { id: 'or', kind: 'openai-compat', name: 'Router', how: 'OpenAI-compatible address', connected: false, machines: 0, hasKey: true, usedBy: 0, status: { code: 'c', tech: 't', plain: 'Needs a key.' }, note: null };
  const s = await failed(t, {
    draw: routed(createElement(ProvidersScreen)), reads: { [path]: { models: [{ id: 'big', tier: 'strong', label: 'big' }] } },
    also: { '/api/projects': { projects: [], choices: { machines: [] } }, '/api/machines': { machines: [] }, '/api/providers': { providers: [provider], people: 1 } },
    open: ['Models'],
  });
  /** The headings that can take the keyboard: some do on this screen from the start. */
  const reachable = () => all(s.m).filter((n) => /^H[1-4]$/.test(n.nodeName) && 'tabindex' in n.attributes).map((n) => n.textContent);
  const before = reachable();
  await press(byText(s.m.box, 'button', 'Try again'));
  await s.answer();
  const first = find(s.m.box, (n) => n.nodeName === 'INPUT')!;
  assert.ok(first && focused(s.m) === first, 'the first name has the keyboard');
  assert.deepEqual(reachable(), before, 'no heading was given the keyboard on the way');
});

/** Something read inside a panel, under a heading of its own page outside it. */
function Read() {
  const { data, error, reload } = useResource<object>('/api/thing');
  return data ? createElement('p', null, 'Read.') : createElement(LoadState, { error, onRetry: reload });
}
const thing = { '/api/thing': {} };

test('in a panel the keyboard stays inside the panel', async (t) => {
  const s = await failed(t, {
    draw: routed(createElement(Page, { title: 'Now', children: createElement(SidePanel, { title: 'A task', onClose() {}, children: createElement(Read) }) })),
    reads: thing,
  });
  await press(byText(s.m.box, 'button', 'Try again'));
  await s.answer();
  assert.ok(focused(s.m) === heading(s.m, 'h2', 'A task'));
});

test('a panel without a heading takes the keyboard itself', async (t) => {
  const s = await failed(t, {
    draw: () => createElement('div', null, createElement('h1', null, 'Outside'), createElement('div', { role: 'dialog' }, createElement(Read))),
    reads: thing,
  });
  await press(byText(s.m.box, 'button', 'Try again'));
  await s.answer();
  const panel = find(s.m.box, (n) => n.attributes.role === 'dialog')!;
  assert.ok(focused(s.m) === panel);
  assert.equal(panel.attributes.tabindex, '-1');
});

test('leaving the screen while the button has the keyboard moves it nowhere', async (t) => {
  const s = await failed(t, { ...plan, draw: () => createElement('main', null, createElement('h1', null, 'Elsewhere'), plan.draw()) });
  await press(byText(s.m.box, 'button', 'Try again'));
  await s.leave();
  assert.ok(focused(s.m) === (s.m.box.ownerDocument as any).body);
});

for (const onButton of [true, false]) {
  test(`a good read in the background, with the keyboard ${onButton ? 'on the button: it goes to the heading' : 'elsewhere: it stays'}`, async (t) => {
    const s = await failed(t, tokens);
    const at = byText(s.m.box, 'button', onButton ? 'Try again' : 'Hide access tokens')!;
    put(at);
    await act(async () => markStale());
    await s.answer();
    assert.equal(byText(s.m.box, 'button', 'Try again'), undefined);
    assert.ok(all(s.m).includes(focused(s.m)));
    assert.ok(focused(s.m) === (onButton ? heading(s.m, 'h2', 'Access tokens') : at));
  });
}
