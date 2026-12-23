// "Try the mock", what was chosen: a kept part no longer looks undecided, the frame stays on the screen of the part that was
// decided on, what the mock cost is said, and what was chosen in earlier mocks is listed and can be changed. Stubbed answers,
// with pages made by the server's own page builder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { lockedMock, openedAt } from '../shared/locked-mock.ts';
import type { Mock } from '../shared/locked-mock.ts';
import { checkLockedPart } from '../shared/locked-page.ts';
import type { MockState } from '../shared/mock.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype' };
const TALK = { state: 'summary', idea: 'Recipes', answered: [], questions: [], summary: SUMMARY, failure: null, cost_usd: 0 };
const LOOK = { name: 'Paper', line: 'Calm, like a cookbook.', css: 'h1 { margin: 0 }', html: '<main><h1>Paper recipes</h1></main>' };
const LOOKS = { can_draw: true, state: 'done', looks: [LOOK], chosen: 0, failure: null, cost_usd: 0 };
const MOCK: Mock = {
  css: 'h1 { margin: 0 }',
  screens: [
    { id: 'list', title: 'All "recipes" <now>', html: '<main><label for="vm-go-add">Add one</label><p id="share">Share</p><input type="checkbox" checked aria-label="Mine"></main>' },
    { id: 'add', title: 'Add a recipe', html: '<main><div id="stars">Stars</div><p id="timer">Timer</p></main>' },
  ],
  added: [
    { screen: 'list', part: 'share', text: 'A button to share a recipe' },
    { screen: 'add', part: 'stars', text: 'Stars for each recipe' },
    { screen: 'add', part: 'timer', text: 'A kitchen timer' },
  ],
};
const DASHED = (part: string) => `[id="${part}"]{outline:2px dashed currentColor!important;outline-offset:2px}`;
const HIDDEN = (part: string) => `[id="${part}"]{display:none!important}`;

const bodyOf = (page: string) => /<body>\n([\s\S]*)\n<\/body>/.exec(page)![1]!;
const ourChecked = (html: string) => [...html.matchAll(/<input type="radio" class="vm-go"[^>]*? id="vm-go-([a-z0-9-]+)" aria-label="[^"]*"( checked)?>/g)]
  .filter((found) => found[2]).map((found) => found[1]);

test('lockedMock: only an undecided part has our dashed outline', () => {
  const page = lockedMock({ title: 'x', mock: MOCK, removed: ['stars'], kept: ['share'] });
  assert.ok(!page.includes(DASHED('share')) && !page.includes(HIDDEN('share')));
  assert.ok(page.includes(HIDDEN('stars')) && !page.includes(DASHED('stars')));
  assert.ok(page.includes(DASHED('timer')));
  assert.equal(lockedMock({ title: 'x', mock: MOCK, removed: [], kept: [] }), lockedMock({ title: 'x', mock: MOCK, removed: [] }));
  assert.throws(() => lockedMock({ title: 'x', mock: MOCK, removed: [], kept: ['nothing'] }), /locked page refused: mock: a kept part that was not added/);
});

test('openedAt moves only which of our inputs is checked', () => {
  const body = bodyOf(lockedMock({ title: 'x', mock: MOCK, removed: [] }));
  assert.deepEqual(ourChecked(body), ['list']);
  const moved = openedAt(body, 'add');
  assert.deepEqual(ourChecked(moved), ['add']);
  assert.ok(moved.includes('<input type="checkbox" checked aria-label="Mine">'), "the model's own checkbox stays");
  assert.equal(openedAt(moved, 'list'), body, 'nothing else changed');
  assert.equal(openedAt(body, 'gone'), body);
  assert.equal(openedAt(moved, 'gone'), moved);
  assert.deepEqual(checkLockedPart({ html: moved, css: '' }), { ok: true });
});

type Choice = Record<string, boolean>;
const stateOf = (over: Partial<MockState> = {}): MockState => ({ can_make: true, state: 'none', page: null, screens: [], added: [], failure: null, cost_usd: 0, ...over });
const done = (kept: Choice = {}, over: Partial<MockState> = {}, mock = MOCK): MockState => stateOf({
  state: 'done', screens: mock.screens.map(({ id, title }) => ({ id, title })),
  page: lockedMock({ title: SUMMARY.name, mock, removed: mock.added.filter((a) => kept[a.part] === false).map((a) => a.part), kept: mock.added.filter((a) => kept[a.part] === true).map((a) => a.part) }),
  added: mock.added.map((a) => ({ ...a, kept: kept[a.part] ?? null })), ...over,
});
const EARLIER = [{ n: 0, text: 'A shopping list', kept: true }, { n: 2, text: 'A <b>dark</b> mode', kept: false }];
const REFUSAL = { error: 'No computer is connected right now.', tech: 'mock refused: no machine is ready or running' };
const PATH = '/api/projects/p2/mock';

async function page(t: TestContext, mock: MockState, mode: 'simple' | 'advanced' = 'simple') {
  const server = { mock, kept: {} as Choice, earlier: mock.earlier?.map((e) => ({ ...e })), refuse: false };
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p2', name: 'Recipes', setup_state: 'setting_up', values: { name: 'Recipes' } }], choices: { machines: [] } }));
  m.net.on('GET /api/projects/p2/start-talk', () => TALK);
  m.net.on('GET /api/projects/p2/looks', () => LOOKS);
  m.net.on(`GET ${PATH}`, () => server.mock);
  let undo = () => {};
  m.net.on(`POST ${PATH}/parts`, (b) => {
    if (server.refuse) return json(409, REFUSAL);
    const before = { kept: { ...server.kept }, earlier: server.earlier?.map((e) => ({ ...e })) };
    if ('earlier' in b) server.earlier!.find((e) => e.n === b.earlier)!.kept = b.kept;
    else if (b.kept === null) delete server.kept[b.part]; else server.kept[b.part] = b.kept;
    const now = () => done(server.kept, server.earlier ? { earlier: server.earlier.map((e) => ({ ...e })) } : {});
    server.mock = now();
    undo = () => { server.kept = before.kept; server.earlier = before.earlier; server.mock = now(); };
    return { changeId: 'u9', note: { tech: 'mock choice changed', plain: 'Your choice is saved.' } };
  });
  m.net.on('POST /api/undo/u9', () => { undo(); return { ok: true }; });
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'all' }); show(true); });
  await m.settle();
  const settled = async () => {
    await act(async () => { await new Promise((end) => setTimeout(end, 100)); });
    await m.settle();
  };
  const becomes = async (next: MockState) => {
    server.mock = next;
    await act(async () => markStale('loops'));
    await m.settle();
  };
  return Object.assign(m, { server, settled, becomes });
}
type Page = Awaited<ReturnType<typeof page>>;

const all = (n: Node_) => n.all() as Node_[];
const section = (m: Mounted) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === 'try-mock')!;
const named = (m: Mounted, name: string) => find(section(m), (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === name)!;
const rows = (m: Mounted) => all(section(m)).filter((n) => n.nodeName === 'LI');
const alerts = (m: Mounted) => all(section(m)).filter((n) => n.attributes.role === 'alert');
const focused = (m: Mounted) => (m.box.ownerDocument as any).activeElement as Node_;
const posts = (m: Mounted) => m.net.sent.filter((s) => s.method === 'POST').map((s) => [s.path, s.body]);
const click = async (p: Page, n: Node_ | undefined) => { await press(n); await p.settled(); };
const opensOn = (m: Mounted) => {
  const frame = find(section(m), (n) => n.nodeName === 'IFRAME')!;
  return ourChecked(Object.entries(frame.attributes).find(([k]) => k.toLowerCase() === 'srcdoc')![1])[0];
};
const pressed = (m: Mounted, text: string) => [named(m, `Keep: ${text}`), named(m, `Remove: ${text}`)].map((n) => n.attributes['aria-pressed']);
const undoLast = (p: Page) => click(p, all(p.box).filter((n) => n.nodeName === 'BUTTON' && n.textContent.trim() === 'Undo').at(-1));

test('after a choice on a part and after its Undo the frame opens on its screen; a new mock opens on its first', async (t) => {
  const m = await page(t, done());
  assert.equal(opensOn(m), 'list');
  await click(m, named(m, 'Remove: Stars for each recipe'));
  assert.equal(opensOn(m), 'add');
  await click(m, named(m, 'Keep: A button to share a recipe'));
  assert.equal(opensOn(m), 'list');
  await undoLast(m);
  assert.equal(opensOn(m), 'list');
  await click(m, named(m, 'Keep: A kitchen timer'));
  assert.equal(opensOn(m), 'add');
  await m.becomes(stateOf({ state: 'making' }));
  const next: Mock = { ...MOCK, screens: [{ ...MOCK.screens[0]!, title: 'Every recipe' }, MOCK.screens[1]!] };
  await m.becomes(done({}, {}, next));
  assert.equal(opensOn(m), 'list');
  // Also when the new one arrives without a wait in between.
  await click(m, named(m, 'Remove: Stars for each recipe'));
  await m.becomes(done({}, {}, next));
  assert.equal(opensOn(m), 'list');
});

test('Undo alone brings the frame back to the screen of the part', async (t) => {
  const m = await page(t, done());
  await click(m, named(m, 'Remove: Stars for each recipe'));
  await click(m, named(m, 'Remove: A button to share a recipe'));
  assert.equal(opensOn(m), 'list');
  // Undo of the choice on the second screen's part, whose message is the older one.
  const first = all(m.box).filter((n) => n.nodeName === 'BUTTON' && n.textContent.trim() === 'Undo')[0];
  await click(m, first);
  assert.equal(opensOn(m), 'add');
});

test('the cost is said under a finished mock, and under a failed one that was paid for', async (t) => {
  const failure = { code: 'mock_lost', tech: 'mock lost', plain: 'No mock was made. Try again.' } as const;
  const cases: [string, MockState, boolean][] = [
    ['finished', done({}, { cost_usd: 0.04 }), true],
    ['failed and paid', stateOf({ state: 'failed', failure, cost_usd: 0.04 }), true],
    ['failed and free', stateOf({ state: 'failed', failure }), false],
  ];
  for (const [name, mock, said] of cases) {
    await t.test(name, async (s) => {
      const text = section(await page(s, mock)).textContent;
      assert.equal(text.includes('Cost: $0.04.'), said, text);
      if (!said) assert.doesNotMatch(text, /[Cc]ost/);
    });
  }
});

test('without earlier choices there is neither their heading nor their line', async (t) => {
  const m = await page(t, done());
  assert.doesNotMatch(section(m).textContent, /What you chose before|A change here shows/);
  assert.equal(rows(m).length, MOCK.added.length);
});

for (const mode of ['simple', 'advanced'] as const) {
  test(`${mode}: earlier choices are listed, changed and cleared once per press, with Undo`, async (t) => {
    const m = await page(t, done({}, { earlier: EARLIER }), mode);
    assert.equal(byText(section(m), 'h3', 'What you chose before')?.textContent, 'What you chose before');
    assert.ok(section(m).textContent.includes('A change here shows after you press "Make it again".'));
    assert.equal(rows(m).length, MOCK.added.length + 2);
    assert.ok(rows(m).at(-1)!.textContent.includes('A <b>dark</b> mode'), 'shown as text');
    assert.deepEqual(pressed(m, 'A shopping list'), ['true', 'false']);
    assert.deepEqual(pressed(m, 'A <b>dark</b> mode'), ['false', 'true']);

    const keep = named(m, 'Keep: A <b>dark</b> mode');
    await act(async () => { (keep as any).focus(); props(keep).onClick(); props(keep).onClick(); });
    await m.settled();
    assert.deepEqual(posts(m), [[`${PATH}/parts`, { earlier: 2, kept: true }]]);
    assert.deepEqual(pressed(m, 'A <b>dark</b> mode'), ['true', 'false']);
    assert.ok(focused(m) === keep, 'the keyboard stays on the pressed button');
    assert.equal(opensOn(m), 'list');
    assert.ok(byText(m.box, 'button', 'Undo'));

    await click(m, keep);
    assert.deepEqual(posts(m)[1], [`${PATH}/parts`, { earlier: 2, kept: null }]);
    assert.deepEqual(pressed(m, 'A <b>dark</b> mode'), ['false', 'false']);
    await undoLast(m);
    assert.deepEqual(pressed(m, 'A <b>dark</b> mode'), ['true', 'false']);
    assert.deepEqual(dialogs(m.box), []);
  });

  test(`${mode}: a refused earlier choice is said in its own row and takes the keyboard`, async (t) => {
    const m = await page(t, done({}, { earlier: EARLIER }), mode);
    m.server.refuse = true;
    await click(m, named(m, 'Remove: A shopping list'));
    const said = alerts(m);
    assert.equal(said.length, 1);
    assert.ok(rows(m)[MOCK.added.length]!.contains(said[0]));
    assert.ok(said[0]!.textContent.includes(mode === 'simple' ? REFUSAL.error : REFUSAL.tech));
    assert.ok(focused(m) === said[0]);
    assert.deepEqual(pressed(m, 'A shopping list'), ['true', 'false']);
  });
}
