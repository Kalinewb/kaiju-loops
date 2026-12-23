// "Choose a look" on Add a project: asked for only once there is a summary, three example screens in locked frames, the
// marks and the note that go with "Draw three others", the choice with Undo, and where the keyboard goes. Stubbed answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype' };
const talkOf = (over: Record<string, unknown> = {}) => ({ state: 'summary', idea: 'Recipes', answered: [], questions: [], summary: SUMMARY, failure: null, cost_usd: 0, ...over });
const LOOKS = [['Paper', 'Calm, like a cookbook.'], ['Night', 'Dark, for the evening.'], ['Market', 'Big cards, like a stall.']]
  .map(([name, line]) => ({ name: name!, line: line!, css: 'h1 { margin: 0 }', html: `<main><h1>${name} recipes</h1></main>` }));
const looksOf = (over: Record<string, unknown> = {}) => ({ can_draw: true, state: 'none', looks: [] as typeof LOOKS, chosen: null as number | null, failure: null, cost_usd: 0, ...over });
const done = (over: Record<string, unknown> = {}) => looksOf({ state: 'done', looks: LOOKS, ...over });
const WAIT = { code: 'looks_wait_pickup', tech: 'looks queued: the machine has not claimed the job yet', plain: 'The computer picks this up within a few seconds.' };
const FAILURE = { code: 'looks_lost', tech: 'looks lost: the lease ran out before the machine answered', plain: 'The computer stopped answering, so no example screens were drawn. Try again.' };
const REFUSAL = { error: 'No computer is connected right now.', tech: 'looks refused: no machine is ready or running' };
const NOTE = { code: 'look_chosen', tech: 'look chosen: Night', plain: 'You chose the look "Night".' };
const INTRO = 'See three example screens for your idea. Nothing is built or started.';
const PICTURES = 'These are only pictures of an idea. Buttons in them do nothing yet.';
const PATH = '/api/projects/p2/looks';

interface Options { looks?: ReturnType<typeof looksOf>; talk?: Record<string, unknown>; draft?: boolean; view?: 'guided' | 'all'; mode?: 'simple' | 'advanced'; unreadable?: boolean }

/** The page against a stub that holds one draft, its talk and its example screens. */
async function page(t: TestContext, o: Options = {}) {
  const server = {
    talk: talkOf(o.talk), looks: o.looks ?? looksOf(), unreadable: o.unreadable ?? false,
    refuse: null as null | typeof REFUSAL,
  };
  const projects = o.draft === false ? [] : [{ id: 'p2', name: 'Recipes', setup_state: 'setting_up', values: { name: 'Recipes' } }];
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects, choices: { machines: [] } }));
  m.net.on('GET /api/projects/p2/start-talk', () => server.talk);
  m.net.on(`GET ${PATH}`, () => (server.unreadable ? json(500, { error: 'The server could not do that.' }) : server.looks));
  m.net.on(`POST ${PATH}`, () => {
    if (server.refuse) return json(409, server.refuse);
    server.looks = looksOf({ state: 'waiting', wait: WAIT });
    return server.looks;
  });
  m.net.on(`POST ${PATH}/choose`, (b) => {
    if (server.refuse) return json(409, server.refuse);
    server.looks = { ...server.looks, chosen: b.look };
    return json(200, { changeId: 'u7', note: NOTE });
  });
  m.net.on('POST /api/undo/u7', () => { server.looks = { ...server.looks, chosen: null }; return { ok: true }; });
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: o.view ?? 'all' }); show(true); });
  await m.settle();
  /** The computer moves the drawing on, and a topic announces it. */
  const becomes = async (looks: ReturnType<typeof looksOf>, topic: 'loops' | 'machines' = 'loops') => {
    server.looks = looks;
    await act(async () => markStale(topic));
    await m.settle();
  };
  return Object.assign(m, { server, becomes });
}
type Page = Awaited<ReturnType<typeof page>>;

const all = (n: Node_) => n.all() as Node_[];
const chooser = (m: Mounted) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === 'choose-look');
const inside = (m: Mounted) => chooser(m)!.textContent;
const heading = (m: Mounted) => byText(m.box, 'h2', 'Choose a look')!;
const button = (m: Mounted, label: string) => byText(chooser(m)!, 'button', label);
const named = (m: Mounted, name: string) => find(chooser(m)!, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === name)!;
const click = async (m: Mounted, n: Node_ | undefined) => { await press(n); await m.settle(); };
const cards = (m: Mounted) => all(chooser(m)!).filter((n) => n.nodeName === 'LI');
const roles = (m: Mounted, role: string) => all(chooser(m)!).filter((n) => n.attributes.role === role);
const focused = (m: Mounted) => (m.box.ownerDocument as any).activeElement as Node_;
const posts = (m: Mounted) => m.net.sent.filter((s) => s.method === 'POST').map((s) => [s.path, s.body]);
const noteBox = (m: Mounted) => find(chooser(m)!, (n) => n.nodeName === 'TEXTAREA')!;
const typeNote = async (m: Mounted, value: string) => { await act(async () => props(noteBox(m)).onChange({ target: { value } })); };

test('without a summary nothing of it is drawn and nothing is asked', async (t) => {
  for (const o of [
    { draft: false },
    { talk: { state: 'none', summary: null } },
    { talk: { state: 'questions', summary: null, questions: ['Who uses it?'] } },
    { talk: { state: 'thinking', summary: null } },
    { talk: { state: 'failed', summary: null, failure: FAILURE } },
  ] satisfies Options[]) {
    await t.test(JSON.stringify(o).slice(0, 60), async (s) => {
      const m = await page(s, o);
      assert.ok(!chooser(m));
      assert.doesNotMatch(m.view(), /Choose a look|three example/);
      assert.deepEqual(m.net.sent.filter((r) => r.path.includes('/looks')), []);
    });
  }
});

test('before the first drawing it says what happens, and two quick presses send one request', async (t) => {
  const m = await page(t);
  assert.ok(inside(m).includes(INTRO));
  assert.deepEqual(posts(m), []);
  await act(async () => { const b = button(m, 'Draw three examples')!; props(b).onClick(); props(b).onClick(); });
  await m.settle();
  assert.deepEqual(posts(m), [[PATH, {}]]);
  assert.ok(inside(m).includes(WAIT.plain));
  assert.ok(!button(m, 'Draw three examples'));
  assert.deepEqual(dialogs(m.box), []);
});

for (const [mode, key, other, open] of [['simple', 'plain', 'tech', 'Show technical detail'], ['advanced', 'tech', 'plain', 'Show plain wording']] as const) {
  /** The sentence is shown in this mode's wording, and the other one opens. */
  const bothShown = async (m: Page, holder: Node_, words: { plain: string; tech: string }) => {
    assert.ok(holder.textContent.includes(words[key]), words[key]);
    assert.ok(!holder.textContent.includes(words[other]));
    await click(m, byText(holder, 'button', open));
    assert.ok(holder.textContent.includes(words[other]), words[other]);
  };

  test(`${mode}: a wait says why, can be asked again, and then says it is drawing`, async (t) => {
    const m = await page(t, { mode, looks: looksOf({ state: 'waiting', wait: WAIT }) });
    await bothShown(m, roles(m, 'status')[0]!, WAIT);
    await click(m, button(m, 'Ask again'));
    assert.deepEqual(posts(m), [[PATH, {}]]);
    await m.becomes(looksOf({ state: 'drawing' }), 'machines');
    assert.deepEqual(roles(m, 'status').map((n) => n.textContent), ['Drawing the examples']);
    assert.ok(!button(m, 'Ask again'));
    assert.deepEqual(roles(m, 'alert'), []);
    assert.deepEqual(dialogs(m.box), []);
  });

  test(`${mode}: a failed drawing gives its reason and Try again asks again`, async (t) => {
    const m = await page(t, { mode, looks: looksOf({ state: 'failed', failure: FAILURE }) });
    await bothShown(m, roles(m, 'status')[0]!, FAILURE);
    assert.deepEqual(roles(m, 'alert'), []);
    assert.deepEqual(dialogs(m.box), []);
    await click(m, button(m, 'Try again'));
    assert.deepEqual(posts(m), [[PATH, {}]]);
    assert.ok(!button(m, 'Try again'));
  });

  test(`${mode}: a refused press says why beside the button, and the next press clears it`, async (t) => {
    const m = await page(t, { mode });
    m.server.refuse = REFUSAL;
    await click(m, button(m, 'Draw three examples'));
    assert.equal(roles(m, 'alert').length, 1);
    await bothShown(m, roles(m, 'alert')[0]!, { plain: REFUSAL.error, tech: REFUSAL.tech });
    assert.ok(button(m, 'Draw three examples'));
    assert.deepEqual(dialogs(m.box), []);
    m.server.refuse = null;
    await click(m, button(m, 'Draw three examples'));
    assert.deepEqual(roles(m, 'alert'), []);
  });
}

test('a failed read has its own line and retry, and is no alert', async (t) => {
  const m = await page(t, { unreadable: true });
  assert.match(roles(m, 'status')[0]!.textContent, /could not be loaded\. The server could not do that\./);
  assert.deepEqual(roles(m, 'alert'), []);
  assert.ok(!button(m, 'Draw three examples'));
  m.server.unreadable = false;
  await click(m, button(m, 'Load again'));
  assert.doesNotMatch(inside(m), /could not be loaded/);
  assert.ok(button(m, 'Draw three examples'));
  assert.deepEqual(dialogs(m.box), []);
});

for (const view of ['guided', 'all'] as const) {
  test(`${view}: three cards, each with its name, line and frame`, async (t) => {
    const m = await page(t, { view, looks: done({ cost_usd: 0.04 }) });
    assert.equal(cards(m).length, 3);
    cards(m).forEach((card, i) => {
      const { name, line, html } = LOOKS[i]!;
      assert.equal(byText(card, 'h3', name)?.textContent, name);
      assert.equal(byText(card, 'p', line)?.textContent, line);
      const frame = find(card, (n) => n.nodeName === 'IFRAME')!;
      const a = Object.fromEntries(Object.entries(frame.attributes).map(([k, v]) => [k.toLowerCase(), v]));
      assert.equal(a.title, `Example: ${name}`);
      assert.equal(a.sandbox, '');
      assert.ok(a.srcdoc!.includes(html));
      const names = all(card).filter((n) => n.nodeName === 'BUTTON').map((n) => n.attributes['aria-label']);
      assert.deepEqual(names, [`I like this: ${name}`, `Not for me: ${name}`, `Choose this look: ${name}`]);
    });
    assert.ok(inside(m).includes(PICTURES));
    assert.ok(inside(m).includes('Nothing else was started. Cost: $0.04.'));
    await m.becomes(done());
    assert.ok(inside(m).includes('Nothing else was started. No cost was reported.'));
    assert.deepEqual(posts(m), []);
    assert.deepEqual(dialogs(m.box), []);
  });
}

test('like and dislike switch each other off, and Draw three others sends them with the note; a refusal keeps all', async (t) => {
  const m = await page(t, { looks: done() });
  const pressed = (name: string) => named(m, name).attributes['aria-pressed'];
  await click(m, named(m, 'Not for me: Paper'));
  await click(m, named(m, 'I like this: Paper'));
  assert.equal(pressed('I like this: Paper'), 'true');
  assert.equal(pressed('Not for me: Paper'), 'false');
  await click(m, named(m, 'I like this: Night'));
  await click(m, named(m, 'I like this: Night'));
  assert.equal(pressed('I like this: Night'), 'false', 'a second press takes the mark back');
  await click(m, named(m, 'Not for me: Market'));
  assert.deepEqual(posts(m), []);
  await typeNote(m, 'Larger pictures.');
  assert.equal(props(noteBox(m)).maxLength, 500);

  m.server.refuse = REFUSAL;
  await click(m, button(m, 'Draw three others'));
  const sent = [PATH, { opinion: { liked: [0], disliked: [2], note: 'Larger pictures.' } }];
  assert.deepEqual(posts(m), [sent]);
  assert.equal(roles(m, 'alert').length, 1);
  assert.equal(props(noteBox(m)).value, 'Larger pictures.');
  assert.equal(pressed('I like this: Paper'), 'true');
  assert.equal(pressed('Not for me: Market'), 'true');

  m.server.refuse = null;
  await click(m, button(m, 'Draw three others'));
  assert.deepEqual(posts(m), [sent, sent]);
  assert.ok(inside(m).includes(WAIT.plain));
  // Other screens carry no marks and no old note.
  await m.becomes(done({ looks: LOOKS.map((l) => ({ ...l, name: `${l.name} two` })) }));
  assert.equal(pressed('I like this: Paper two'), 'false');
  assert.equal(pressed('Not for me: Market two'), 'false');
  assert.equal(props(noteBox(m)).value, '');
  assert.deepEqual(dialogs(m.box), []);
});

test('Choose this look saves once, offers Undo, and the card says Chosen', async (t) => {
  const m = await page(t, { looks: done() });
  await act(async () => { const b = named(m, 'Choose this look: Night'); (b as any).focus(); props(b).onClick(); props(b).onClick(); });
  await m.settle();
  assert.deepEqual(posts(m), [[`${PATH}/choose`, { look: 1 }]]);
  assert.ok(m.view().includes(NOTE.plain));
  const mark = byText(cards(m)[1]!, 'p', 'Chosen')!;
  assert.ok(mark, 'the card says Chosen');
  assert.ok(focused(m) === mark, 'the keyboard is where the button was');
  assert.ok(!named(m, 'Choose this look: Night'));
  assert.ok(named(m, 'Choose this look: Paper'));
  assert.deepEqual(dialogs(m.box), []);
  await click(m, byText(m.box, 'button', 'Undo'));
  // The app reads everything again a moment after a send.
  await act(async () => { await new Promise((end) => setTimeout(end, 100)); });
  await m.settle();
  assert.deepEqual(posts(m)[1], ['/api/undo/u7', {}]);
  assert.ok(named(m, 'Choose this look: Night'));
  assert.ok(!byText(chooser(m)!, 'p', 'Chosen'));
});

test('a refused choice is said in its card', async (t) => {
  const m = await page(t, { looks: done() });
  m.server.refuse = REFUSAL;
  await click(m, named(m, 'Choose this look: Market'));
  const alerts = roles(m, 'alert');
  assert.equal(alerts.length, 1);
  assert.ok(cards(m)[2]!.contains(alerts[0]));
  assert.ok(named(m, 'Choose this look: Market'));
  assert.deepEqual(dialogs(m.box), []);
});

test('examples that were waited for move the keyboard to the heading', async (t) => {
  const m = await page(t);
  await click(m, button(m, 'Draw three examples'));
  assert.ok(focused(m) === heading(m), 'the pressed button is gone, so the heading has the keyboard');
  const elsewhere = byText(m.box, 'a', 'Back to the app')!;
  (elsewhere as any).focus();
  await m.becomes(looksOf({ state: 'drawing' }));
  assert.ok(focused(m) === elsewhere, 'drawing moves nothing');
  await m.becomes(done());
  assert.ok(focused(m) === heading(m), 'the heading has the keyboard');
  assert.equal(heading(m).attributes.tabindex, '-1');
});

test('examples do not take the keyboard from a field being typed in', async (t) => {
  const m = await page(t, { looks: looksOf({ state: 'drawing' }) });
  const idea = find(m.box, (n) => n.nodeName === 'TEXTAREA' && n.attributes['aria-labelledby'] === 'start-talk')!;
  (idea as any).focus();
  await m.becomes(done());
  assert.equal(cards(m).length, 3);
  assert.ok(focused(m) === idea, 'the field keeps the keyboard');
});

test('examples that were there when the page opened move nothing', async (t) => {
  const m = await page(t, { looks: done() });
  assert.ok(focused(m) !== heading(m));
  await m.becomes(done({ chosen: 0 }));
  assert.ok(focused(m) !== heading(m));
});
