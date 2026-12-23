// "Try the mock" on Add a project: drawn only once a look is chosen, asked for by one press, waited for with its reason,
// shown in the locked frame and nowhere else, and each thing the AI added kept or removed with Undo. Stubbed answers, with
// pages made by the server's own page builder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { lockedMock, openedAt } from '../shared/locked-mock.ts';
import type { Mock } from '../shared/locked-mock.ts';
import type { MockState } from '../shared/mock.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype' };
const TALK = { state: 'summary', idea: 'Recipes', answered: [], questions: [], summary: SUMMARY, failure: null, cost_usd: 0 };
const LOOK = { name: 'Paper', line: 'Calm, like a cookbook.', css: 'h1 { margin: 0 }', html: '<main><h1>Paper recipes</h1></main>' };
const LOOKS = { can_draw: true, state: 'done', looks: [LOOK], chosen: 0, failure: null, cost_usd: 0 };

/** Words that are only in the mock's own html. */
const INSIDE = 'Grandmother soup';
const MOCK: Mock = {
  css: 'h1 { margin: 0 }',
  screens: [
    { id: 'list', title: 'All recipes', html: `<main><h1>${INSIDE}</h1><label for="vm-go-add">Add one</label><p id="share">Share</p></main>` },
    { id: 'add', title: 'Add a recipe', html: '<main><h1>New</h1><input type="text" aria-label="Name"><div id="stars">Stars</div></main>' },
  ],
  added: [
    { screen: 'list', part: 'share', text: 'A button to share a recipe' },
    { screen: 'add', part: 'stars', text: 'Stars for each recipe' },
  ],
};
type Kept = Record<string, boolean>;
const pageOf = (title: string, mock: Mock, kept: Kept) => lockedMock({ title, mock, removed: mock.added.filter((a) => kept[a.part] === false).map((a) => a.part) });

const stateOf = (over: Partial<MockState> = {}): MockState => ({ can_make: true, state: 'none', page: null, screens: [], added: [], failure: null, cost_usd: 0, ...over });
const done = (kept: Kept = {}, mock = MOCK): MockState => stateOf({
  state: 'done', page: pageOf(SUMMARY.name, mock, kept), screens: mock.screens.map(({ id, title }) => ({ id, title })),
  added: mock.added.map((a) => ({ ...a, kept: kept[a.part] ?? null })),
});
const WAIT = { code: 'mock_wait_pickup', tech: 'mock queued: the machine has not claimed the job yet', plain: 'The computer picks this up within a few seconds.' } as const;
const FAILURE = { code: 'mock_lost', tech: 'mock lost: the lease ran out before the machine answered', plain: 'The computer stopped answering, so no mock was made. Try again.' } as const;
const REFUSAL = { error: 'No computer is connected right now.', tech: 'mock refused: no machine is ready or running' };
const INTRO = 'See your idea as screens you can click. Nothing is built or started.';
const UNASKED = "You didn't ask for this";
const ALL_ASKED = 'Everything here is what you asked for.';
const NOTHING_REAL = 'Click through it. Nothing here is real yet.';
const PATH = '/api/projects/p2/mock';
const [SHARE, STARS] = MOCK.added.map((a) => a.text) as [string, string];

interface Options { mock?: MockState; talk?: Record<string, unknown>; draft?: boolean; mode?: 'simple' | 'advanced'; unreadable?: boolean }

/** The page against a stub that holds one draft with a chosen look, and its mock. */
async function page(t: TestContext, o: Options = {}) {
  const server = {
    mock: o.mock ?? stateOf(), unreadable: o.unreadable ?? false, kept: {} as Kept,
    refuse: null as null | typeof REFUSAL,
  };
  const projects = o.draft === false ? [] : [{ id: 'p2', name: 'Recipes', setup_state: 'setting_up', values: { name: 'Recipes' } }];
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects, choices: { machines: [] } }));
  m.net.on('GET /api/projects/p2/start-talk', () => ({ ...TALK, ...o.talk }));
  m.net.on('GET /api/projects/p2/looks', () => LOOKS);
  m.net.on(`GET ${PATH}`, () => (server.unreadable ? json(500, { error: 'The server could not do that.' }) : server.mock));
  m.net.on(`POST ${PATH}`, () => {
    if (server.refuse) return json(409, server.refuse);
    server.mock = stateOf({ state: 'waiting', wait: WAIT });
    return server.mock;
  });
  let undo: Kept = {};
  m.net.on(`POST ${PATH}/parts`, (b) => {
    if (server.refuse) return json(409, server.refuse);
    undo = { ...server.kept };
    if (b.kept === null) delete server.kept[b.part]; else server.kept[b.part] = b.kept;
    server.mock = done(server.kept);
    return { changeId: 'u9', note: { tech: `mock part changed: ${b.part}`, plain: 'Your choice is saved.' } };
  });
  m.net.on('POST /api/undo/u9', () => { server.kept = undo; server.mock = done(undo); return { ok: true }; });
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'all' }); show(true); });
  await m.settle();
  /** The app reads everything again a moment after a send. */
  const settled = async () => {
    await act(async () => { await new Promise((end) => setTimeout(end, 100)); });
    await m.settle();
  };
  /** The computer moves the mock on, and a topic announces it. */
  const becomes = async (mock: MockState, topic: 'loops' | 'machines' = 'loops') => {
    server.mock = mock;
    await act(async () => markStale(topic));
    await m.settle();
  };
  return Object.assign(m, { server, settled, becomes });
}
type Page = Awaited<ReturnType<typeof page>>;

const all = (n: Node_) => n.all() as Node_[];
const section = (m: Mounted) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === 'try-mock');
const inside = (m: Mounted) => section(m)!.textContent;
const heading = (m: Mounted) => byText(section(m)!, 'h2', 'Try the mock')!;
const button = (m: Mounted, label: string) => byText(section(m)!, 'button', label);
const named = (m: Mounted, name: string) => find(section(m)!, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === name)!;
const roles = (m: Mounted, role: string) => all(section(m)!).filter((n) => n.attributes.role === role);
const rows = (m: Mounted) => all(section(m)!).filter((n) => n.nodeName === 'LI');
const focused = (m: Mounted) => (m.box.ownerDocument as any).activeElement as Node_;
const posts = (m: Mounted) => m.net.sent.filter((s) => s.method === 'POST').map((s) => [s.path, s.body]);
const click = async (p: Page, n: Node_ | undefined) => { await press(n); await p.settled(); };
const lower = (n: Node_) => Object.fromEntries(Object.entries(n.attributes).map(([k, v]) => [k.toLowerCase(), v]));
const frameIn = (n: Node_) => find(n, (c) => c.nodeName === 'IFRAME');
const pressed = (m: Mounted, text: string) => [named(m, `Keep: ${text}`), named(m, `Remove: ${text}`)].map((n) => n.attributes['aria-pressed']);
const twice = async (p: Page, n: Node_) => {
  await act(async () => { (n as any).focus(); props(n).onClick(); props(n).onClick(); });
  await p.settled();
};

test('nothing of it is drawn or asked without a summary', async (t) => {
  for (const o of [{ draft: false }, { talk: { state: 'none', summary: null } }, { talk: { state: 'thinking', summary: null } }] satisfies Options[]) {
    await t.test(JSON.stringify(o), async (s) => {
      const m = await page(s, o);
      assert.ok(!section(m));
      assert.deepEqual(m.net.sent.filter((r) => r.path.includes('/mock')), []);
    });
  }
});

test('it is drawn under "Choose a look", and only while a look is chosen', async (t) => {
  const m = await page(t, { mock: stateOf({ can_make: false }) });
  assert.ok(!section(m));
  await m.becomes(stateOf());
  const headings = all(m.box).filter((n) => n.nodeName === 'H2').map((n) => n.textContent);
  assert.equal(headings.indexOf('Try the mock'), headings.indexOf('Choose a look') + 1);
  await m.becomes(stateOf({ can_make: false }), 'machines');
  assert.ok(!section(m));
  assert.deepEqual(posts(m), []);
});

for (const [mode, key, other, open] of [['simple', 'plain', 'tech', 'Show technical detail'], ['advanced', 'tech', 'plain', 'Show plain wording']] as const) {
  /** The sentence is shown in this mode's wording, and the other one opens. */
  const bothShown = async (p: Page, holder: Node_, words: { plain: string; tech: string }) => {
    assert.ok(holder.textContent.includes(words[key]), words[key]);
    assert.ok(!holder.textContent.includes(words[other]));
    await click(p, byText(holder, 'button', open));
    assert.ok(holder.textContent.includes(words[other]), words[other]);
  };

  test(`${mode}: before the first mock it says what happens, and one press sends one request`, async (t) => {
    const m = await page(t, { mode });
    assert.ok(inside(m).includes(INTRO));
    assert.ok(!frameIn(section(m)!));
    assert.deepEqual(posts(m), []);
    await twice(m, button(m, 'Make the mock')!);
    assert.deepEqual(posts(m), [[PATH, {}]]);
    assert.ok(!button(m, 'Make the mock'));
    assert.ok(focused(m) === heading(m), 'the pressed button is gone, so the heading has the keyboard');
    assert.deepEqual(dialogs(m.box), []);
  });

  test(`${mode}: a wait says why, can be asked again, and then says it is being made`, async (t) => {
    const m = await page(t, { mode, mock: stateOf({ state: 'waiting', wait: WAIT }) });
    await bothShown(m, roles(m, 'status')[0]!, WAIT);
    await click(m, button(m, 'Ask again'));
    assert.deepEqual(posts(m), [[PATH, {}]]);
    await m.becomes(stateOf({ state: 'making' }), 'machines');
    assert.deepEqual(roles(m, 'status').map((n) => n.textContent), ['Making the mock']);
    assert.ok(!button(m, 'Ask again'));
    assert.ok(!frameIn(section(m)!));
    assert.deepEqual(roles(m, 'alert'), []);
  });

  test(`${mode}: a failed mock gives its reason and Try again asks again`, async (t) => {
    const m = await page(t, { mode, mock: stateOf({ state: 'failed', failure: FAILURE }) });
    await bothShown(m, roles(m, 'status')[0]!, FAILURE);
    assert.deepEqual(roles(m, 'alert'), []);
    await click(m, button(m, 'Try again'));
    assert.deepEqual(posts(m), [[PATH, {}]]);
    assert.ok(!button(m, 'Try again'));
  });

  test(`${mode}: a refused press says why beside the button and takes the keyboard`, async (t) => {
    const m = await page(t, { mode });
    m.server.refuse = REFUSAL;
    await click(m, button(m, 'Make the mock'));
    const alerts = roles(m, 'alert');
    assert.equal(alerts.length, 1);
    assert.ok(focused(m) === alerts[0], 'the refusal has the keyboard');
    await bothShown(m, alerts[0]!, { plain: REFUSAL.error, tech: REFUSAL.tech });
    assert.ok(button(m, 'Make the mock'));
    assert.deepEqual(dialogs(m.box), []);
    m.server.refuse = null;
    await click(m, button(m, 'Make the mock'));
    assert.deepEqual(roles(m, 'alert'), []);
  });

  test(`${mode}: a press refused because the look is gone is still said, and offers nothing`, async (t) => {
    const m = await page(t, { mode });
    m.server.refuse = REFUSAL;
    m.server.mock = stateOf({ can_make: false });
    await click(m, button(m, 'Make the mock'));
    assert.equal(roles(m, 'alert').length, 1);
    assert.ok(!button(m, 'Make the mock'));
    await m.becomes(stateOf());
    assert.deepEqual(roles(m, 'alert'), []);
    assert.ok(button(m, 'Make the mock'));
  });

  test(`${mode}: a failed read has its own line and retry, and is no alert`, async (t) => {
    const m = await page(t, { mode, unreadable: true });
    assert.match(roles(m, 'status')[0]!.textContent, /The mock could not be loaded\. The server could not do that\./);
    assert.deepEqual(roles(m, 'alert'), []);
    assert.ok(!button(m, 'Make the mock'));
    m.server.unreadable = false;
    await click(m, button(m, 'Load again'));
    assert.doesNotMatch(inside(m), /could not be loaded/);
    assert.ok(button(m, 'Make the mock'));
  });

  test(`${mode}: the mock is shown in the locked frame and nowhere else, and can be made again`, async (t) => {
    const m = await page(t, { mode, mock: done() });
    const frame = lower(frameIn(section(m)!)!);
    assert.equal(frame.title, 'Mock of your idea');
    assert.equal(frame.sandbox, '');
    // The frame's page is the server's page, all of it, under the frame's own title.
    assert.equal(frame.srcdoc, pageOf('Mock of your idea', MOCK, {}));
    assert.match(frame.class!, /(^| )h-\[640px\]( |$)/);
    assert.match(frame.class!, /(^| )w-full( |$)/);
    const body = (m.box.ownerDocument as any).body as Node_;
    assert.ok(!body.textContent.includes(INSIDE), 'the page of the mock is not text of our own page');
    const holding = all(body).filter((n) => Object.values(n.attributes).some((v) => v.includes(INSIDE)));
    assert.equal(holding.length, 1);
    assert.ok(holding[0] === frameIn(section(m)!), 'only the frame holds it');
    assert.deepEqual(Object.entries(lower(holding[0]!)).filter(([, v]) => v.includes(INSIDE)).map(([k]) => k), ['srcdoc']);
    assert.ok(inside(m).includes(NOTHING_REAL));
    await click(m, button(m, 'Make it again'));
    assert.deepEqual(posts(m), [[PATH, {}]]);
    assert.ok(!frameIn(section(m)!));
    assert.ok(focused(m) === heading(m));
  });

  test(`${mode}: each added thing has its screen, and Keep and Remove save at once, with Undo`, async (t) => {
    const m = await page(t, { mode, mock: done() });
    const srcdoc = () => lower(frameIn(section(m)!)!).srcdoc;
    const saved = () => (mode === 'simple' ? 'Your choice is saved.' : 'mock part changed: stars');
    assert.equal(byText(section(m)!, 'h3', UNASKED)?.textContent, UNASKED);
    assert.ok(!inside(m).includes(ALL_ASKED));
    assert.equal(rows(m).length, 2);
    assert.ok(rows(m)[0]!.textContent.includes(SHARE) && rows(m)[0]!.textContent.includes('All recipes'));
    assert.ok(rows(m)[1]!.textContent.includes(STARS) && rows(m)[1]!.textContent.includes('Add a recipe'));
    assert.deepEqual(pressed(m, STARS), ['false', 'false']);

    const remove = named(m, `Remove: ${STARS}`);
    await twice(m, remove);
    assert.deepEqual(posts(m), [[`${PATH}/parts`, { part: 'stars', kept: false }]]);
    assert.deepEqual(pressed(m, STARS), ['false', 'true']);
    assert.deepEqual(pressed(m, SHARE), ['false', 'false']);
    assert.equal(srcdoc(), openedAt(pageOf('Mock of your idea', MOCK, { stars: false }), 'add'), 'the frame shows the page the server now gives');
    assert.ok(focused(m) === remove, 'the keyboard stays on the pressed button');
    assert.ok(m.view().includes(saved()));
    assert.ok(byText(m.box, 'button', 'Undo'));

    const keep = named(m, `Keep: ${STARS}`);
    await click(m, keep);
    assert.deepEqual(posts(m)[1], [`${PATH}/parts`, { part: 'stars', kept: true }]);
    assert.deepEqual(pressed(m, STARS), ['true', 'false']);
    assert.ok(focused(m) === keep);

    await click(m, keep);
    assert.deepEqual(posts(m)[2], [`${PATH}/parts`, { part: 'stars', kept: null }]);
    assert.deepEqual(pressed(m, STARS), ['false', 'false']);
    assert.equal(posts(m).length, 3);

    // The last message's Undo puts "Keep" back.
    const undo = all(m.box).filter((n) => n.nodeName === 'BUTTON' && n.textContent.trim() === 'Undo').at(-1);
    await click(m, undo);
    assert.deepEqual(posts(m)[3], ['/api/undo/u9', {}]);
    assert.deepEqual(pressed(m, STARS), ['true', 'false']);
    assert.deepEqual(dialogs(m.box), []);
  });

  test(`${mode}: a refused choice is said in its row and takes the keyboard`, async (t) => {
    const m = await page(t, { mode, mock: done() });
    m.server.refuse = REFUSAL;
    await click(m, named(m, `Keep: ${STARS}`));
    const alerts = roles(m, 'alert');
    assert.equal(alerts.length, 1);
    assert.ok(rows(m)[1]!.contains(alerts[0]));
    assert.ok(focused(m) === alerts[0]);
    await bothShown(m, alerts[0]!, { plain: REFUSAL.error, tech: REFUSAL.tech });
    assert.deepEqual(pressed(m, STARS), ['false', 'false']);
    assert.ok(!byText(m.box, 'button', 'Undo'));
  });

  test(`${mode}: a refusal keeps the keyboard when the row it was about is gone`, async (t) => {
    const m = await page(t, { mode, mock: done() });
    m.server.refuse = REFUSAL;
    // A newer mock was made meanwhile, so the read that follows the refusal no longer has that row.
    m.server.mock = stateOf({ state: 'making' });
    await click(m, named(m, `Remove: ${SHARE}`));
    const alerts = roles(m, 'alert');
    assert.equal(alerts.length, 1);
    assert.equal(rows(m).length, 0);
    assert.ok(focused(m) === alerts[0], 'the refusal has the keyboard');
    await m.becomes(done());
    assert.deepEqual(roles(m, 'alert'), [], 'it is old news once the mock is here');
  });

  test(`${mode}: a mock that added nothing says so`, async (t) => {
    const m = await page(t, { mode, mock: done({}, { ...MOCK, added: [] }) });
    assert.ok(inside(m).includes(ALL_ASKED));
    assert.ok(!inside(m).includes(UNASKED));
    assert.equal(rows(m).length, 0);
    assert.ok(frameIn(section(m)!));
  });
}
