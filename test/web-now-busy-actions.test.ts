// A change that is not sent because another one has no answer yet says so, a double press stays quiet, an answered or
// dismissed question is said in both wordings, and the hint box shows its limit before the server has to refuse.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import type { OpenQuestion } from '../shared/questions.ts';
import type { Mode } from '../shared/api.ts';
import type { Stage } from '../shared/flow.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { clearToasts } = await import('../web/src/lib/toast.ts');
const { connection } = await import('../web/src/lib/connection.ts');
const { setMe } = await import('../web/src/lib/me.ts');
const { refreshAll } = await import('../web/src/lib/resource.ts');

const BUSY = 'Another change is still on its way, so this was not done. Try again in a moment.';
const midnight = () => new Date().setHours(0, 0, 0, 0);
const w = (tech: string, plain: string) => ({ tech, plain });
const none = w('none', 'None.');
const board: NowAnswer = {
  projects: 1, since: midnight(), red: [], moves: [],
  cards: [{ id: 'N-1', stage: 'ready', priority: 'high', title: 'Now playing', projectName: 'Notch', status: w('waiting', 'Waiting for its turn.') }],
  figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 },
};
const detail = (stage: Stage): TaskDetail => ({
  id: 'N-1', stage, priority: 'high', title: 'Now playing', projectName: 'Notch', status: w('waiting', 'Waiting for its turn.'), attempts: [],
  assignees: [{ value: 'auto', label: w('Automatic', 'Automatic') }, { value: 'p1', label: w('Ada', 'Ada') }], assigned: 'auto',
  reason: w('not assigned', 'Nobody has this task yet.'), ...(stage === 'held' ? { canStart: true as const } : {}),
});
const question = (id: string, label: string): OpenQuestion => ({
  id, kind: 'question', project: 'Notch', taskId: null, taskTitle: id, blocks: null, body: w('cap', 'It did not work.'),
  choices: [{ label, action: 'retry', primary: true }], canDismiss: true,
});

/** Lets promises and drawing run. */
const flush = async () => { for (let i = 0; i < 20; i++) await act(async () => { await new Promise<void>((r) => setImmediate(r)); }); };

/** Now with one card. With a `stage`, that card's detail is open. Every POST waits until `answer` gives it. */
async function open(t: TestContext, o: { stage?: Stage; mode?: Mode; questions?: OpenQuestion[] } = {}) {
  clearToasts();
  connection.report(true);
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  m.net.on(`GET /api/now?since=${midnight()}`, () => board);
  m.net.on('GET /api/questions', () => ({ questions: o.questions ?? [] }));
  m.net.on('GET /api/tasks/N-1', () => detail(o.stage ?? 'ready'));
  const held: ((r: Response) => void)[] = [];
  for (const path of ['tasks/N-1/top', 'tasks/N-1/stop', 'tasks/N-1/start', 'tasks/N-1/assign', 'tasks/N-1/hint', 'questions/q1/answer', 'questions/q1/dismiss', 'questions/q2/answer', 'questions/q2/dismiss']) {
    m.net.on(`POST /api/${path}`, () => new Promise<Response>((r) => { held.push(r); }));
  }
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'guided' }));
  await m.settle();
  await act(async () => refreshAll()); // the first read ran before the answers above were in place
  await m.settle();
  if (o.stage) { await press(find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes('Now playing'))!); await m.settle(); }
  return { m, held };
}
type Page = { m: Mounted; held: ((r: Response) => void)[] };

const tap = async (n: Node_ | undefined) => { await press(n); await flush(); };
const button = (p: Page, label: string) => byText(p.m.box, 'button', label);
const inPanel = (p: Page, name: string) => find(find(p.m.box, (n) => n.attributes.role === 'dialog')!, (n) => n.nodeName === name)!;
const posts = (p: Page) => p.m.net.sent.filter((s) => s.method === 'POST').map((s) => s.path.replace('/api/', ''));
/** How many messages on the screen hold these words. */
const said = (p: Page, sentence: string) => (p.m.box.all() as Node_[]).filter((n) => ['status', 'alert'].includes(n.attributes.role!) && n.textContent.includes(sentence)).length;
const assign = async (p: Page, value: string) => {
  await act(async () => { props(inPanel(p, 'SELECT')).onChange({ target: { value } }); });
  await flush();
};
/** Gives the oldest held answer. */
const answer = async (p: Page, body: unknown = { changeId: 'c1', note: { code: 'n', ...w('done', 'Done.') } }) => {
  await act(async () => { p.held.shift()!(new Response(JSON.stringify(body), { status: 200, headers: { 'x-change-id': 'c1' } })); });
  await flush();
};

for (const [stage, label, route] of [['ready', 'Stop', 'stop'], ['held', 'Start', 'start']] as const) {
  test(`while another change is on its way, ${label} and Assigned to send nothing and say so`, async (t) => {
    // A held task has no "Move to top", so there the choice in "Assigned to" is the change on its way.
    const p = await open(t, { stage });
    if (stage === 'ready') await tap(button(p, 'Move to top')); else await assign(p, 'p1');
    const first = posts(p);
    assert.equal(first.length, 1);
    await tap(button(p, label));
    assert.deepEqual(posts(p), first);
    assert.equal(said(p, BUSY), 1);
    if (stage === 'ready') {
      await assign(p, 'p1');
      assert.deepEqual(posts(p), first);
      assert.equal(said(p, BUSY), 2);
      assert.equal(props(inPanel(p, 'SELECT')).value, 'auto', 'the list shows what the server holds');
    }
    await answer(p);
    await tap(button(p, label));
    assert.deepEqual(posts(p), [...first, `tasks/N-1/${route}`], 'after the answer the same press is sent');
  });
}

test('a double press on Stop, or the same choice again, sends one request and says nothing about waiting', async (t) => {
  const p = await open(t, { stage: 'ready' });
  await tap(button(p, 'Stop'));
  await tap(button(p, 'Stop'));
  assert.deepEqual(posts(p), ['tasks/N-1/stop']);
  assert.equal(said(p, BUSY), 0);
  await answer(p);
  await assign(p, 'p1');
  await assign(p, 'p1');
  assert.deepEqual(posts(p), ['tasks/N-1/stop', 'tasks/N-1/assign']);
  assert.equal(said(p, BUSY), 0);
});

test('while one question is being answered, another is not sent and says so; the same question stays quiet', async (t) => {
  const p = await open(t, { questions: [question('q1', 'Try again'), question('q2', 'Go on')] });
  await tap(button(p, 'Try again'));
  await tap(button(p, 'Try again'));
  assert.equal(said(p, BUSY), 0);
  await tap(button(p, 'Go on'));
  assert.deepEqual(posts(p), ['questions/q1/answer']);
  assert.equal(said(p, BUSY), 1);
  await answer(p, { ok: true, changeId: 'c1' });
  await tap(button(p, 'Go on'));
  assert.deepEqual(posts(p), ['questions/q1/answer', 'questions/q2/answer']);
});

const NOTE = w('sample project: nothing follows', 'This is a sample project.');
for (const [mode, answered, dismissed, note] of [
  ['simple', 'Answered: Try again.', 'Question dismissed.', NOTE.plain],
  ['advanced', 'question closed: the choice "Try again" was recorded as its answer', 'question closed: recorded as dismissed, with no answer', NOTE.tech],
] as const) {
  test(`an answer and a dismissal are said in the ${mode} wording, with Undo`, async (t) => {
    const p = await open(t, { mode, questions: [question('q1', 'Try again')] });
    await tap(button(p, 'Try again'));
    await answer(p, { ok: true, changeId: 'c1', note: NOTE });
    assert.equal(said(p, `${answered} ${note}`), 1, p.m.view());
    assert.ok(button(p, 'Undo'));
    await act(async () => clearToasts());
    await tap(button(p, 'Dismiss'));
    await answer(p, { ok: true, changeId: 'c1' });
    assert.equal(said(p, dismissed), 1, p.m.view());
    assert.ok(button(p, 'Undo'));
  });
}

/** The task detail with "Give a hint" open. */
async function hinting(t: TestContext, mode: Mode = 'simple') {
  const p = await open(t, { stage: 'ready', mode });
  await tap(button(p, 'Give a hint'));
  const input = () => inPanel(p, 'INPUT');
  const type = (value: string) => act(async () => { props(input()).onChange({ target: { value } }); });
  const submit = async () => { await act(async () => { props(inPanel(p, 'FORM')).onSubmit({ preventDefault() {} }); }); await flush(); };
  /** The text of what the box names as its description. */
  const line = () => {
    const id = props(input())['aria-describedby'];
    return id ? find(inPanel(p, 'FORM'), (n) => (props(n)?.id ?? n.attributes.id) === id)!.textContent : undefined;
  };
  const off = () => !!props(find(inPanel(p, 'FORM'), (n) => n.nodeName === 'BUTTON')!).disabled;
  return { p, input, type, submit, line, off };
}

test('a hint near the limit shows what is left; over it, how much too long, with Send off and the text whole', async (t) => {
  const h = await hinting(t);
  await h.type('x'.repeat(950));
  assert.equal(h.line(), 'You have 50 characters left.');
  assert.equal(h.off(), false);
  await h.type('x'.repeat(1012));
  assert.equal(h.line(), 'That is 12 characters too long. Shorten it to send it.');
  assert.equal(h.off(), true);
  assert.equal(props(h.input()).value.length, 1012);
  assert.equal(props(h.input()).maxLength, undefined);
  await h.submit();
  assert.deepEqual(posts(h.p), []);
  const line = find(inPanel(h.p, 'FORM'), (n) => n.nodeName === 'P')!;
  assert.equal(line.attributes.role, undefined, 'not announced at every key');
  assert.equal(line.attributes['aria-live'], undefined);
  await h.type('x'.repeat(1000));
  assert.equal(h.line(), 'You have 0 characters left.');
  await h.submit();
  assert.equal(h.p.m.net.sent.find((s) => s.method === 'POST')!.body.text.length, 1000);
});

test('a short hint shows no count, and spaces around the text are not counted', async (t) => {
  const h = await hinting(t);
  await h.type('Look at the timer');
  assert.equal(h.line(), undefined);
  await h.type(`${' '.repeat(50)}${'x'.repeat(900)}${' '.repeat(200)}`);
  assert.equal(h.line(), undefined, '100 left is not yet fewer than 100');
  await h.type(`  ${'x'.repeat(999)}  `);
  assert.equal(h.line(), 'You have 1 character left.');
  assert.equal(h.off(), false);
});

test('the count has its technical wording in Advanced', async (t) => {
  const h = await hinting(t, 'advanced');
  await h.type('x'.repeat(1001));
  assert.equal(h.line(), 'hint length: 1 character over the limit after trimming; sending is off');
});
