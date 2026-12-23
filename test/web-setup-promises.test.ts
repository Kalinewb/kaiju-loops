// "Check the promises" on Add a project: asked only once a look is chosen and drawn once there is a mock, written by one
// press, waited for with its reason, shown as two short lists of plain text, and each sentence changed, removed or added
// with Undo, while a refusal keeps what was typed. Stubbed answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { PromiseLine, PromiseState } from '../shared/promise-list.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype' };
const TALK = { state: 'summary', idea: 'Recipes', answered: [], questions: [], summary: SUMMARY, failure: null, cost_usd: 0 };
const LOOK = { name: 'Paper', line: 'Calm, like a cookbook.', css: 'h1 { margin: 0 }', html: '<main><h1>Paper recipes</h1></main>' };
const looksOf = (chosen: number | null) => ({ can_draw: true, state: 'done', looks: [LOOK], chosen, failure: null, cost_usd: 0 });
const NO_MOCK = { can_make: false, state: 'none', page: null, screens: [], added: [], failure: null, cost_usd: 0 };

const stateOf = (over: Partial<PromiseState> = {}): PromiseState => ({ can_make: true, undecided: 0, state: 'none', lines: [], outdated: false, failure: null, cost_usd: 0, ...over });
const LINES: PromiseLine[] = [
  { id: 'a', kind: 'promise', text: 'You can add a recipe.', by: 'ai' },
  { id: 'b', kind: 'promise', text: 'Your recipes are kept.', by: 'owner' },
  { id: 'n', kind: 'not_included', text: 'No shopping lists.', by: 'ai' },
];
const done = (lines = LINES, over: Partial<PromiseState> = {}) => stateOf({ state: 'done', lines, ...over });
const WAIT = { code: 'promises_wait_pickup', tech: 'promises queued: the machine has not claimed the job yet', plain: 'The computer picks this up within a few seconds.' } as const;
const FAILURE = { code: 'promises_lost', tech: 'promises lost: the lease ran out before the machine answered', plain: 'The computer stopped answering, so no list of promises was written. Try again.' } as const;
const REFUSAL = { error: 'The list says that already. Nothing was changed.', tech: 'promises line refused: another line has the same text' };
const NOTE = { tech: 'promises line changed', plain: 'The sentence was changed.' };
const INTRO = 'Get one page of plain sentences your app must keep. Nothing is built or started.';
const UNDECIDED = 'First choose Keep or Remove for every part above.';
const KEEP = 'The finished app must keep these. Change what is not right.';
const CHANGED = 'The mock changed after these were written.';
const PATH = '/api/projects/p2/promises';

interface Options { list?: PromiseState; chosen?: number | null; mode?: 'simple' | 'advanced'; unreadable?: boolean }

/** The page against a stub that holds one draft with its looks and its promises. */
async function page(t: TestContext, o: Options = {}) {
  const server = {
    list: o.list ?? stateOf(), unreadable: o.unreadable ?? false, chosen: o.chosen === undefined ? 0 : o.chosen,
    refuse: null as null | typeof REFUSAL,
  };
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p2', name: 'Recipes', setup_state: 'setting_up', values: { name: 'Recipes' } }], choices: { machines: [] } }));
  m.net.on('GET /api/projects/p2/start-talk', () => TALK);
  m.net.on('GET /api/projects/p2/looks', () => looksOf(server.chosen));
  m.net.on('GET /api/projects/p2/mock', () => NO_MOCK);
  m.net.on(`GET ${PATH}`, () => (server.unreadable ? json(500, { error: 'The server could not do that.' }) : server.list));
  m.net.on(`POST ${PATH}`, () => {
    if (server.refuse) return json(409, server.refuse);
    server.list = stateOf({ state: 'waiting', wait: WAIT });
    return server.list;
  });
  const changed = (lines: PromiseLine[]) => {
    if (server.refuse) return json(409, server.refuse);
    server.list = done(lines, { outdated: server.list.outdated });
    return { changeId: 'u9', note: NOTE };
  };
  m.net.on(`POST ${PATH}/lines`, (b) => changed([...server.list.lines, { id: 'new', by: 'owner', ...b }]));
  for (const { id } of LINES) {
    m.net.on(`PATCH ${PATH}/lines/${id}`, (b) => changed(server.list.lines.map((l) => (l.id === id ? { ...l, text: b.text, by: 'owner' as const } : l))));
    m.net.on(`DELETE ${PATH}/lines/${id}`, () => changed(server.list.lines.filter((l) => l.id !== id)));
  }
  m.net.on('POST /api/undo/u9', () => ({ ok: true }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'all' }); show(true); });
  await m.settle();
  const settled = async () => {
    await act(async () => { await new Promise((end) => setTimeout(end, 100)); });
    await m.settle();
  };
  const becomes = async (list: PromiseState, topic: 'loops' | 'machines' = 'loops') => {
    server.list = list;
    await act(async () => markStale(topic));
    await m.settle();
  };
  return Object.assign(m, { server, settled, becomes });
}
type Page = Awaited<ReturnType<typeof page>>;

const all = (n: Node_) => n.all() as Node_[];
const section = (m: Mounted) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === 'check-promises');
const inside = (m: Mounted) => section(m)!.textContent;
const heading = (m: Mounted) => byText(section(m)!, 'h2', 'Check the promises')!;
const button = (m: Mounted, label: string) => byText(section(m)!, 'button', label);
const named = (m: Mounted, name: string) => find(section(m)!, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === name)!;
const roles = (m: Mounted, role: string) => all(section(m)!).filter((n) => n.attributes.role === role);
const rows = (m: Mounted) => all(section(m)!).filter((n) => n.nodeName === 'LI');
const field = (m: Mounted, label: string) => {
  const l = byText(section(m)!, 'label', label);
  return l && find(section(m)!, (n) => n.nodeName === 'INPUT' && n.attributes.id === l.attributes.for);
};
const type = (n: Node_ | undefined, value: string) => act(async () => { (n as any).focus(); props(n).onChange({ target: { value } }); });
const valueOf = (n: Node_ | undefined) => props(n).value as string;
const focused = (m: Mounted) => (m.box.ownerDocument as any).activeElement as Node_;
const sends = (m: Mounted) => m.net.sent.filter((s) => s.method !== 'GET').map((s) => [s.method, s.path, s.body]);
const click = async (p: Page, n: Node_ | undefined) => { await press(n); await p.settled(); };

test('nothing of it is drawn or asked without a chosen look', async (t) => {
  const m = await page(t, { chosen: null });
  assert.ok(!section(m));
  assert.deepEqual(m.net.sent.filter((r) => r.path.includes('/promises')), []);
});

test('nothing is drawn before there is a mock, and it comes once there is', async (t) => {
  const m = await page(t, { list: stateOf({ can_make: false }) });
  assert.ok(!section(m));
  await m.becomes(stateOf(), 'machines');
  const titles = all(m.box).filter((n) => n.nodeName === 'H2').map((n) => n.textContent);
  assert.ok(titles.includes('Check the promises'));
  assert.ok(titles.indexOf('Check the promises') > titles.indexOf('Choose a look'));
  assert.deepEqual(sends(m), []);
});

for (const [mode, key, other] of [['simple', 'plain', 'tech'], ['advanced', 'tech', 'plain']] as const) {
  const shown = (holder: Node_, words: { plain: string; tech: string }) => {
    assert.ok(holder.textContent.includes(words[key]), words[key]);
    assert.ok(!holder.textContent.includes(words[other]));
  };
  const bothShown = async (p: Page, holder: Node_, words: { plain: string; tech: string }) => {
    shown(holder, words);
    await click(p, byText(holder, 'button', mode === 'simple' ? 'Show technical detail' : 'Show plain wording'));
    assert.ok(holder.textContent.includes(words[other]), words[other]);
  };

  test(`${mode}: before the first list, two quick presses send one request`, async (t) => {
    const m = await page(t, { mode });
    assert.ok(inside(m).includes(INTRO));
    const write = button(m, 'Write the promises')!;
    await act(async () => { (write as any).focus(); props(write).onClick(); props(write).onClick(); });
    await m.settled();
    assert.deepEqual(sends(m), [['POST', PATH, {}]]);
    assert.ok(!button(m, 'Write the promises'));
    assert.ok(focused(m) === heading(m));
    assert.deepEqual(dialogs(m.box), []);
  });

  test(`${mode}: the button is off with its reason while a part is undecided`, async (t) => {
    const m = await page(t, { mode, list: stateOf({ can_make: false, undecided: 2 }) });
    const write = button(m, 'Write the promises')!;
    assert.equal(props(write).disabled, true);
    const reason = find(section(m)!, (n) => n.attributes.id === write.attributes['aria-describedby']);
    assert.equal(reason?.textContent, UNDECIDED);
    await m.becomes(stateOf());
    assert.equal(props(button(m, 'Write the promises')).disabled, false);
    assert.ok(!inside(m).includes(UNDECIDED));
  });

  test(`${mode}: a wait says why, can be asked again, then says they are being written`, async (t) => {
    const m = await page(t, { mode, list: stateOf({ state: 'waiting', wait: WAIT }) });
    await bothShown(m, roles(m, 'status')[0]!, WAIT);
    await click(m, button(m, 'Ask again'));
    assert.deepEqual(sends(m), [['POST', PATH, {}]]);
    await m.becomes(stateOf({ state: 'writing' }), 'machines');
    assert.deepEqual(roles(m, 'status').map((n) => n.textContent), ['Writing the promises']);
    assert.ok(!button(m, 'Ask again'));
  });

  test(`${mode}: a failed writing gives its reason and Try again asks again`, async (t) => {
    const m = await page(t, { mode, list: stateOf({ state: 'failed', failure: FAILURE }) });
    await bothShown(m, roles(m, 'status')[0]!, FAILURE);
    await click(m, button(m, 'Try again'));
    assert.deepEqual(sends(m), [['POST', PATH, {}]]);
  });

  test(`${mode}: a failed read has its own line and retry`, async (t) => {
    const m = await page(t, { mode, unreadable: true });
    assert.match(roles(m, 'status')[0]!.textContent, /The promises could not be loaded\. The server could not do that\./);
    assert.deepEqual(roles(m, 'alert'), []);
    m.server.unreadable = false;
    await click(m, button(m, 'Load again'));
    assert.ok(button(m, 'Write the promises'));
  });

  test(`${mode}: the finished list, its cost, and writing it again`, async (t) => {
    const m = await page(t, { mode, list: done(LINES, { cost_usd: 0.02 }) });
    assert.ok(inside(m).includes(KEEP));
    assert.deepEqual(all(section(m)!).filter((n) => n.nodeName === 'H3').map((n) => n.textContent), ['Your app will', 'Not included']);
    assert.deepEqual(rows(m).map((n) => n.textContent.includes('Yours')), [false, true, false]);
    assert.ok(inside(m).includes('Nothing else was started. Cost: '));
    assert.ok(!inside(m).includes(CHANGED));
    assert.ok(button(m, 'Write them again'));
    await m.becomes(done(LINES.slice(0, 2), { outdated: true }));
    assert.ok(inside(m).includes('Nothing is left out so far.'));
    assert.ok(inside(m).includes(CHANGED));
    assert.ok(inside(m).includes('Your own sentences stay.'));
    assert.ok(inside(m).indexOf(CHANGED) < inside(m).indexOf(KEEP));
    await click(m, button(m, 'Write them again'));
    assert.deepEqual(sends(m), [['POST', PATH, {}]]);
    assert.ok(focused(m) === heading(m));
  });

  test(`${mode}: Change, Remove and Add each send their request and offer Undo`, async (t) => {
    const m = await page(t, { mode, list: done() });
    const said = () => { assert.ok(m.view().includes(NOTE[key])); assert.ok(byText(m.box, 'button', 'Undo')); };

    await click(m, named(m, 'Change: You can add a recipe.'));
    const box = field(m, 'Change this sentence')!;
    assert.equal(valueOf(box), 'You can add a recipe.');
    assert.ok(focused(m) === box);
    await type(box, '   ');
    await click(m, button(m, 'Save'));
    assert.deepEqual(sends(m), [], 'a blank text sends nothing');
    await type(box, 'You can add a dish.');
    await click(m, button(m, 'Save'));
    assert.deepEqual(sends(m), [['PATCH', `${PATH}/lines/a`, { text: 'You can add a dish.' }]]);
    said();
    assert.ok(focused(m) === named(m, 'Change: You can add a dish.'), 'after Save the keyboard is on Change');

    await click(m, named(m, 'Change: Your recipes are kept.'));
    await click(m, button(m, 'Cancel'));
    assert.ok(focused(m) === named(m, 'Change: Your recipes are kept.'), 'after Cancel too');
    assert.equal(sends(m).length, 1);

    for (const [label, kind] of [['Add to what your app will do', 'promise'], ['Add to what is not included', 'not_included']] as const) {
      const add = () => all(section(m)!).filter((n) => n.nodeName === 'BUTTON' && n.textContent === 'Add')[kind === 'promise' ? 0 : 1];
      const before = sends(m).length;
      await click(m, add());
      assert.equal(sends(m).length, before, 'a blank text sends nothing');
      await type(field(m, label), `New ${kind}`);
      await click(m, add());
      assert.deepEqual(sends(m).at(-1), ['POST', `${PATH}/lines`, { kind, text: `New ${kind}` }]);
      assert.equal(valueOf(field(m, label)), '');
      said();
    }

    await click(m, byText(m.box, 'button', 'Undo'));
    assert.deepEqual(sends(m).at(-1), ['POST', '/api/undo/u9', {}]);
    assert.deepEqual(dialogs(m.box), []);
  });

  test(`${mode}: after a removal the keyboard goes to the next line, or to the list's heading`, async (t) => {
    const m = await page(t, { mode, list: done() });
    await click(m, named(m, 'Remove: You can add a recipe.'));
    assert.deepEqual(sends(m), [['DELETE', `${PATH}/lines/a`, undefined]]);
    assert.ok(byText(m.box, 'button', 'Undo'));
    assert.ok(focused(m) === named(m, 'Remove: Your recipes are kept.'));
    await click(m, named(m, 'Remove: Your recipes are kept.'));
    assert.ok(focused(m) === byText(section(m)!, 'h3', 'Your app will'));
    await click(m, named(m, 'Remove: No shopping lists.'));
    assert.ok(focused(m) === byText(section(m)!, 'h3', 'Not included'));
  });

  test(`${mode}: a refusal shows both wordings beside the control, takes the keyboard and keeps the text`, async (t) => {
    const m = await page(t, { mode, list: done() });
    m.server.refuse = REFUSAL;
    const words = { plain: REFUSAL.error, tech: REFUSAL.tech };
    const alert = () => { const a = roles(m, 'alert'); assert.equal(a.length, 1); assert.ok(focused(m) === a[0]); return a[0]!; };

    await click(m, named(m, 'Change: You can add a recipe.'));
    await type(field(m, 'Change this sentence'), 'Your recipes are kept.');
    await click(m, button(m, 'Save'));
    assert.ok(rows(m)[0]!.contains(alert()));
    await bothShown(m, alert(), words);
    assert.equal(valueOf(field(m, 'Change this sentence')), 'Your recipes are kept.');
    await click(m, button(m, 'Cancel'));
    assert.deepEqual(roles(m, 'alert'), []);

    await type(field(m, 'Add to what is not included'), 'No shopping lists.');
    await click(m, all(section(m)!).filter((n) => n.nodeName === 'BUTTON' && n.textContent === 'Add')[1]);
    shown(alert(), words);
    assert.equal(valueOf(field(m, 'Add to what is not included')), 'No shopping lists.');

    await click(m, named(m, 'Remove: No shopping lists.'));
    assert.ok(rows(m)[2]!.contains(alert()));

    await click(m, button(m, 'Write them again'));
    shown(alert(), words);
    assert.ok(!byText(m.box, 'button', 'Undo'));
    assert.deepEqual(dialogs(m.box), []);
  });
}

test('a sentence that holds markup is shown as those characters', async (t) => {
  const text = 'Titles show <b>bold</b> words.';
  const m = await page(t, { list: done([{ id: 'a', kind: 'promise', text, by: 'ai' }]) });
  assert.ok(rows(m)[0]!.textContent.includes(text));
  assert.ok(!all(section(m)!).some((n) => n.nodeName === 'B'));
  assert.ok(named(m, `Remove: ${text}`));
});
