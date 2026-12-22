// "Use this summary" on Add a project: one press fills in the name and stage, with Undo. A refusal is said beside the
// summary, and opening the page sends nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

const LINE = 'Fills in the name and the stage below, and adds the first steps as goals. Nothing is started.';
const NOTE = { code: 'start_talk_used', tech: 'start talk summary used: 2 goals added', plain: 'The summary is filled in, and its 2 first steps are goals on Plan. Nothing was started.' };
const SAME = { code: 'start_talk_used_same', tech: 'start talk summary already used: no change', plain: 'The summary is already filled in, so nothing was changed.' };
const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe', 'Find a recipe'], stage: 'prototype' };
const talkOf = (over: Record<string, unknown> = {}) => ({ state: 'summary', idea: 'Recipes', answered: [], questions: [], summary: SUMMARY, failure: null, cost_usd: 0, ...over });
const USE = '/api/projects/p2/start-talk/use';
const BEFORE = { repo_url: '/srv/recipes', name: '' };

/** The page against a stub that holds one draft and its talk. `use` is what pressing the button is answered with. */
async function page(t: TestContext, o: { talk?: Record<string, unknown>; view?: 'guided' | 'all'; mode?: 'simple' | 'advanced' } = {}) {
  const server = {
    values: { ...BEFORE } as Record<string, unknown>,
    use: null as null | (() => Response),
  };
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p2', name: server.values.name, setup_state: 'setting_up', values: { ...server.values } }], choices: { machines: [] } }));
  m.net.on('GET /api/projects/p2/start-talk', () => talkOf(o.talk));
  m.net.on(`POST ${USE}`, () => {
    if (server.use) return server.use();
    server.values = { ...server.values, name: SUMMARY.name, stage: SUMMARY.stage };
    return json(200, { changeId: 'u7', note: NOTE });
  });
  m.net.on('POST /api/undo/u7', () => { server.values = { ...BEFORE }; return { ok: true }; });
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: o.view ?? 'all' }); show(true); });
  await m.settle();
  return Object.assign(m, { server });
}

const all = (m: Mounted) => m.box.all() as Node_[];
const button = (m: Mounted, label = 'Use this summary') => byText(m.box, 'button', label);
const click = async (m: Mounted, label?: string) => { await press(button(m, label)); await m.settle(); };
const alerts = (m: Mounted) => all(m).filter((n) => n.attributes.role === 'alert');
const focused = (m: Mounted) => (m.box.ownerDocument as any).activeElement as Node_;
const sends = (m: Mounted) => m.net.sent.filter((s) => s.method !== 'GET').map((s) => `${s.method} ${s.path}`);
const nameField = (m: Mounted) => {
  const l = find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent === 'Name');
  const c = l && find(m.box, (n) => n.attributes.id === l.attributes.for);
  assert.ok(c, 'no name field');
  return c;
};

test('the button and its line show with a summary, and opening the page sends nothing', async (t) => {
  const m = await page(t);
  assert.ok(button(m));
  const line = find(m.box, (n) => n.nodeName === 'SPAN' && n.textContent === LINE)!;
  assert.ok(line, 'the line is there');
  assert.equal(button(m)!.attributes['aria-describedby'], line.attributes.id);
  assert.deepEqual(sends(m), []);
});

for (const [name, talk] of [
  ['while waiting', { state: 'waiting', summary: null }],
  ['while thinking', { state: 'thinking', summary: null }],
  ['with open questions', { state: 'questions', questions: ['Who uses it?'], summary: null }],
  ['after a failure', { state: 'failed', summary: null, failure: { code: 'x', tech: 'lost', plain: 'No answer.' } }],
] as const) {
  test(`there is no button ${name}`, async (t) => {
    const m = await page(t, { talk });
    assert.equal(button(m), undefined);
    assert.ok(!m.view().includes(LINE));
    assert.deepEqual(sends(m), []);
  });
}

test('two presses send one request, the note offers Undo, and Undo posts the change', async (t) => {
  const m = await page(t);
  await act(async () => { const b = button(m)!; (b as any).focus(); props(b).onClick(); props(b).onClick(); });
  await m.settle();
  assert.deepEqual(sends(m), [`POST ${USE}`]);
  assert.ok(m.view().includes(NOTE.plain));
  assert.ok(focused(m) === button(m), 'the keyboard stays on the button');
  assert.ok(!('disabled' in button(m)!.attributes));
  assert.equal(props(nameField(m)).value, SUMMARY.name);
  await click(m, 'Undo');
  // The app reads everything again a moment after a send.
  await act(async () => { await new Promise((done) => setTimeout(done, 100)); });
  await m.settle();
  assert.deepEqual(sends(m), [`POST ${USE}`, 'POST /api/undo/u7']);
  assert.equal(props(nameField(m)).value, '');
});

test('the button is off while the request is on its way', async (t) => {
  const m = await page(t);
  let answer: (r: Response) => void = () => {};
  m.net.on(`POST ${USE}`, () => new Promise<Response>((done) => { answer = done; }) as unknown as Response);
  await press(button(m));
  assert.ok('disabled' in button(m)!.attributes);
  await act(async () => answer(json(200, { changeId: null, note: SAME })));
  await m.settle();
  assert.ok(!('disabled' in button(m)!.attributes));
});

test('all settings: the name and stage below are the ones the server now holds', async (t) => {
  const m = await page(t);
  assert.equal(props(nameField(m)).value, '');
  await click(m);
  assert.equal(props(nameField(m)).value, SUMMARY.name);
  const stage = find(m.box, (n) => n.nodeName === 'INPUT' && props(n).value === SUMMARY.stage)!;
  assert.equal(props(stage).checked, true);
});

test('guided: the name step shows the name the server now holds', async (t) => {
  const m = await page(t, { view: 'guided' });
  // Next is the form's send button.
  await act(async () => props(find(m.box, (n) => n.nodeName === 'FORM')!).onSubmit({ preventDefault() {} }));
  await m.settle();
  assert.equal(props(nameField(m)).value, '');
  await click(m);
  assert.equal(props(nameField(m)).value, SUMMARY.name);
});

test('text being typed in another field stays', async (t) => {
  const m = await page(t);
  const label = find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent === 'Where is the code?')!;
  const repo = () => find(m.box, (n) => n.attributes.id === label.attributes.for)!;
  await act(async () => { props(repo()).onChange({ target: { value: '/srv/half' } }); });
  await click(m);
  assert.equal(props(repo()).value, '/srv/half');
  assert.equal(props(nameField(m)).value, SUMMARY.name);
});

test('a null change id shows the note with no Undo', async (t) => {
  const m = await page(t);
  m.server.use = () => json(200, { changeId: null, note: SAME });
  await click(m);
  assert.ok(m.view().includes(SAME.plain));
  assert.equal(button(m, 'Undo'), undefined);
});

for (const [mode, shown] of [['simple', 'There is no summary to use yet. Nothing was changed.'], ['advanced', 'start talk use refused: the talk has no summary']] as const) {
  test(`${mode}: a refusal takes the keyboard, keeps the summary and goes at the next press`, async (t) => {
    const m = await page(t, { mode });
    m.server.use = () => json(409, { error: 'There is no summary to use yet. Nothing was changed.', tech: 'start talk use refused: the talk has no summary' });
    await click(m);
    assert.deepEqual(alerts(m).map((n) => n.textContent), [`${shown}${mode === 'simple' ? 'Show technical detail' : 'Show plain wording'}`]);
    assert.ok(focused(m) === alerts(m)[0], 'the refusal has the keyboard');
    assert.ok(m.view().includes(SUMMARY.text));
    assert.equal(button(m, 'Undo'), undefined);
    m.server.use = null;
    await click(m);
    assert.deepEqual(alerts(m), []);
    await act(async () => markStale('loops'));
    await m.settle();
    assert.deepEqual(sends(m), [`POST ${USE}`, `POST ${USE}`]);
  });
}
