// "What do you want to build?" on Add a project: the idea, the questions, the summary and a failure, with stubbed answers.
// Opening the page without a draft asks nothing for this section, the draft is made once, and typed text survives a refusal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

const talkOf = (over: Record<string, unknown> = {}) => ({ state: 'none', idea: '', answered: [], questions: [], summary: null, failure: null, cost_usd: 0, ...over });
const IDEA = 'A place for my recipes';
const QUESTIONS = ['Who uses it?', 'On what do they use it?'];
const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe', 'Find a recipe'], stage: 'prototype' };
const FAILURE = { code: 'start_talk_lost', tech: 'start talk lost: the lease ran out', plain: 'The machine stopped answering, so your idea got no answer. Try again.' };

/** The page against a stub that holds one talk. `draft` is a project that was left half-way; `refuse` refuses every send. */
async function page(t: TestContext, o: { draft?: boolean; talk?: Record<string, unknown>; view?: 'guided' | 'all'; mode?: 'simple' | 'advanced'; unreadable?: boolean } = {}) {
  const projects = o.draft ? [{ id: 'p2', name: '', setup_state: 'setting_up', values: {} as Record<string, unknown> }] : [];
  const server = { talk: talkOf(o.talk), refuse: null as null | { error: string; tech: string }, unreadable: o.unreadable ?? false };
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects, choices: { machines: [] } }));
  m.net.on('POST /api/projects', (b) => {
    projects.unshift({ id: 'p2', name: '', setup_state: 'setting_up', values: { ...b } });
    return new Response(JSON.stringify({ id: 'p2', values: { ...b } }), { status: 201, headers: { 'x-change-id': 'c1' } });
  });
  m.net.on('GET /api/projects/p2/start-talk', () => (server.unreadable ? json(500, { error: 'The server could not do that.' }) : server.talk));
  m.net.on('POST /api/projects/p2/start-talk', (b) => {
    if (server.refuse) return json(409, server.refuse);
    server.talk = talkOf({ state: 'waiting', idea: b.idea ?? server.talk.idea });
    return server.talk;
  });
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: o.view ?? 'all' }); show(true); });
  await m.settle();
  /** The machine moves the talk on, and the 'loops' topic announces it. */
  const becomes = async (over: Record<string, unknown>) => {
    server.talk = talkOf({ idea: server.talk.idea, ...over });
    await act(async () => markStale('loops'));
    await m.settle();
  };
  return Object.assign(m, { server, becomes });
}

const all = (m: Mounted) => m.box.all() as Node_[];
const section = (m: Mounted) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === 'start-talk')!;
const button = (m: Mounted, label: string) => byText(m.box, 'button', label);
const ideaBox = (m: Mounted) => find(m.box, (n) => n.nodeName === 'TEXTAREA' && n.attributes['aria-labelledby'] === 'start-talk')!;
const labelled = (m: Mounted, label: string) => {
  const l = find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent === label);
  const c = l && find(m.box, (n) => n.attributes.id === l.attributes.for);
  assert.ok(c, `no field named "${label}"`);
  return c;
};
const type = async (n: Node_, value: string) => { await act(async () => props(n).onChange({ target: { value }, currentTarget: n })); };
const click = async (m: Mounted, label: string) => { await press(button(m, label)); await m.settle(); };
const disabled = (m: Mounted, label: string) => 'disabled' in button(m, label)!.attributes;
const alerts = (m: Mounted) => all(m).filter((n) => n.attributes.role === 'alert').map((n) => n.textContent);
const focused = (m: Mounted) => (m.box.ownerDocument as any).activeElement as Node_;
const talkRequests = (m: Mounted) => m.net.sent.filter((s) => s.path.endsWith('/start-talk'));
const posts = (m: Mounted, path: string) => m.net.sent.filter((s) => s.method === 'POST' && s.path === path).map((s) => s.body);

for (const view of ['guided', 'all'] as const) {
  test(`${view}: opening the page without a draft sends nothing for this section and adds no alert`, async (t) => {
    const m = await page(t, { view });
    assert.ok(byText(m.box, 'h2', 'What do you want to build?'));
    assert.match(m.view(), /Only the question agent runs, on a small model\. Nothing else is started\./);
    assert.deepEqual(talkRequests(m), []);
    assert.deepEqual(m.net.sent.filter((s) => s.method !== 'GET'), []);
    assert.deepEqual(alerts(m), []);
    assert.ok(disabled(m, 'Ask me questions'));
    assert.match(section(m).textContent, /Type your idea first\./);
  });
}

test('the button makes the draft once, sends the idea and says it is thinking', async (t) => {
  const m = await page(t);
  await type(ideaBox(m), IDEA);
  // Two presses before the page is drawn again.
  await act(async () => { const b = button(m, 'Ask me questions')!; props(b).onClick(); props(b).onClick(); });
  await m.settle();
  assert.deepEqual(posts(m, '/api/projects'), [{}]);
  assert.deepEqual(posts(m, '/api/projects/p2/start-talk'), [{ idea: IDEA }]);
  assert.match(m.view(), /Thinking of questions/);
  assert.ok(disabled(m, 'Ask me questions'));
  assert.match(section(m).textContent, /Wait for the reply first\./);
  assert.equal(props(ideaBox(m)).value, IDEA);
});

test('questions arrive with labelled fields and focus, and the answers are sent in order', async (t) => {
  const m = await page(t);
  await type(ideaBox(m), IDEA);
  await click(m, 'Ask me questions');
  await m.becomes({ state: 'questions', questions: QUESTIONS });
  assert.ok(focused(m) === labelled(m, QUESTIONS[0]), 'the first question has the keyboard');
  assert.ok(disabled(m, 'Send answers'));
  assert.match(section(m).textContent, /Answer every question first\./);
  await type(labelled(m, QUESTIONS[0]), 'Me.');
  await type(labelled(m, QUESTIONS[1]), 'A phone.');
  await click(m, 'Send answers');
  assert.deepEqual(posts(m, '/api/projects/p2/start-talk')[1], { answers: ['Me.', 'A phone.'] });
  assert.equal(posts(m, '/api/projects').length, 1);
  assert.match(m.view(), /Thinking of questions/);
});

test('the summary shows its parts and what it cost, and changes no setting', async (t) => {
  const m = await page(t);
  await type(ideaBox(m), IDEA);
  await click(m, 'Ask me questions');
  await m.becomes({ state: 'summary', summary: SUMMARY, cost_usd: 0.03 });
  for (const words of [SUMMARY.name, SUMMARY.text, ...SUMMARY.first_steps, 'Nothing else was started. Cost: $0.03.']) {
    assert.ok(section(m).textContent.includes(words), words);
  }
  assert.ok(focused(m) === byText(m.box, 'h3', SUMMARY.name), 'the summary has the keyboard');
  assert.deepEqual(m.net.sent.filter((s) => s.method === 'PATCH'), []);
  await m.becomes({ state: 'summary', summary: SUMMARY });
  assert.match(m.view(), /Nothing else was started\. No cost was reported\./);
});

for (const [mode, shown] of [['simple', FAILURE.plain], ['advanced', FAILURE.tech]] as const) {
  test(`${mode}: a failed talk gives its reason and Try again asks again`, async (t) => {
    const m = await page(t, { draft: true, mode, talk: { state: 'failed', idea: IDEA, failure: FAILURE } });
    assert.ok(section(m).textContent.includes(shown));
    assert.deepEqual(alerts(m), []);
    await click(m, 'Try again');
    assert.deepEqual(posts(m, '/api/projects/p2/start-talk'), [{ again: true }]);
    assert.deepEqual(posts(m, '/api/projects'), []);
    assert.match(m.view(), /Thinking of questions/);
  });
}

test('a resumed draft shows its open questions without taking the keyboard', async (t) => {
  const m = await page(t, { draft: true, talk: { state: 'questions', idea: IDEA, questions: QUESTIONS } });
  assert.equal(props(ideaBox(m)).value, IDEA);
  for (const q of QUESTIONS) labelled(m, q);
  assert.ok(focused(m) !== labelled(m, QUESTIONS[0]), 'opening the page moves nothing');
  assert.ok(disabled(m, 'Ask me questions'));
  assert.match(section(m).textContent, /Change your idea to ask again\./);
  assert.deepEqual(posts(m, '/api/projects'), []);
});

test('a refused send says why and keeps everything typed', async (t) => {
  const m = await page(t, { draft: true, talk: { state: 'questions', idea: IDEA, questions: QUESTIONS } });
  m.server.refuse = { error: 'No computer is connected right now.', tech: 'start talk refused: no machine' };
  await type(labelled(m, QUESTIONS[0]), 'Me.');
  await type(labelled(m, QUESTIONS[1]), 'A phone.');
  await click(m, 'Send answers');
  assert.deepEqual(alerts(m), ['No computer is connected right now.Show technical detail']);
  assert.equal(props(labelled(m, QUESTIONS[0])).value, 'Me.');
  assert.equal(props(labelled(m, QUESTIONS[1])).value, 'A phone.');
  await type(ideaBox(m), 'Something else');
  await click(m, 'Ask me questions');
  assert.equal(props(ideaBox(m)).value, 'Something else');
});

test('a refused first send keeps the idea, and the next press uses the same draft', async (t) => {
  const m = await page(t);
  m.server.refuse = { error: 'No AI provider is ready on your computer.', tech: 'x' };
  await type(ideaBox(m), IDEA);
  await click(m, 'Ask me questions');
  assert.equal(props(ideaBox(m)).value, IDEA);
  assert.deepEqual(alerts(m), ['No AI provider is ready on your computer.Show technical detail']);
  m.server.refuse = null;
  await click(m, 'Ask me questions');
  assert.equal(posts(m, '/api/projects').length, 1);
  assert.equal(posts(m, '/api/projects/p2/start-talk').length, 2);
  assert.deepEqual(alerts(m), []);
});

test('a talk that cannot be read has its own line and retry, and the page stays usable', async (t) => {
  const n = await page(t, { draft: true, unreadable: true });
  assert.match(n.view(), /could not be loaded\. The server could not do that\./);
  assert.deepEqual(alerts(n), []);
  assert.ok(byText(n.box, 'button', 'Finish'));
  n.server.unreadable = false;
  await click(n, 'Load again');
  assert.doesNotMatch(n.view(), /could not be loaded/);
});
