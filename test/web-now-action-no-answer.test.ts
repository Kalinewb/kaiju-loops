// A button on Now, or Undo, that gets no answer ends with a plain reason instead of blocking the buttons without a word.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, choose, createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import type { OpenQuestion } from '../shared/questions.ts';
import type { Mode } from '../shared/api.ts';
import type { Stage } from '../shared/flow.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { FeedbackPanel } = await import('../web/src/app/FeedbackPanel.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { SEND_LIMIT_MS } = await import('../web/src/lib/api.ts');
const { connection } = await import('../web/src/lib/connection.ts');
const { forgetSends } = await import('../web/src/lib/drafts.ts');
const { setMe } = await import('../web/src/lib/me.ts');
const { refreshAll } = await import('../web/src/lib/resource.ts');

const PLAIN = 'VibMngr did not answer in time. It may still have been done, so look before you do it again.';
const TECH = 'no answer to the request within the time limit of 30 seconds; the server may have processed the request';
const NOTE = 'You stopped this task.';
const midnight = () => new Date().setHours(0, 0, 0, 0);
const w = (tech: string, plain: string) => ({ tech, plain });
const none = w('none', 'None.');
const board = (more: Partial<NowAnswer> = {}): NowAnswer => ({
  projects: 1, since: midnight(), red: [], moves: [],
  cards: [{ id: 'N-1', stage: 'ready', priority: 'high', title: 'Now playing', projectName: 'Notch', status: w('waiting', 'Waiting for its turn.') }],
  figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 },
  ...more,
});
const detail = (stage: Stage): TaskDetail => ({
  id: 'N-1', stage, priority: 'high', title: 'Now playing', projectName: 'Notch', status: w('waiting', 'Waiting for its turn.'), attempts: [],
  assignees: [{ value: 'auto', label: w('Automatic', 'Automatic') }, { value: 'p1', label: w('Ada', 'Ada') }], assigned: 'auto',
  reason: w('not assigned', 'Nobody has this task yet.'), ...(stage === 'held' ? { canStart: true as const } : {}),
});
const question: OpenQuestion = {
  id: 'q1', kind: 'question', project: 'Notch', taskId: null, taskTitle: 'Sync', blocks: null, body: w('cap', 'It did not work.'),
  choices: [{ label: 'Try again', action: 'retry', primary: true }], canDismiss: true,
};

/** Lets promises and drawing run without moving the clock, which the tests move by hand. */
const flush = async () => { for (let i = 0; i < 20; i++) await act(async () => { await new Promise<void>((r) => setImmediate(r)); }); };

/** Runs the mounted page on a clock that stands still. Each held answer waits until the test gives it. */
function clock(t: TestContext, m: Mounted) {
  const answers: ((r: Response) => void)[] = [];
  const hold = (key: string) => m.net.on(key, () => new Promise<Response>((r) => { answers.push(r); }));
  const freeze = () => t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = async (ms: number) => { await act(async () => { t.mock.timers.tick(ms); }); await flush(); };
  const tap = async (n: Node_ | undefined) => { await press(n); await flush(); };
  /** Gives the newest held answer, then lets the lists be told to read again. */
  const respond = async (body: unknown, headers: Record<string, string> = {}) => {
    await act(async () => { answers.at(-1)!(new Response(JSON.stringify(body), { status: 200, headers })); });
    await flush();
    await tick(100);
  };
  const button = (label: string) => byText(m.box, 'button', label);
  const sent = (method: string, path: string) => m.net.sent.filter((s) => s.method === method && s.path.startsWith(path)).length;
  const advanced = async () => { await act(async () => setMe({ ...m.net.me, mode: 'advanced' })); await flush(); };
  return { m, answers, hold, freeze, tick, tap, respond, button, sent, advanced };
}

/** Now with one card. With a `stage`, that card's detail is open. */
async function open(t: TestContext, o: { stage?: Stage; mode?: Mode; now?: Partial<NowAnswer>; questions?: OpenQuestion[] } = {}) {
  connection.report(true);
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  m.net.on(`GET /api/now?since=${midnight()}`, () => board(o.now));
  m.net.on('GET /api/questions', () => ({ questions: o.questions ?? [] }));
  m.net.on('GET /api/tasks/N-1', () => detail(o.stage ?? 'ready'));
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'guided' }));
  await m.settle();
  await act(async () => refreshAll()); // the first read ran before the answers above were in place
  await m.settle();
  if (o.stage) { await press(find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes('Now playing'))!); await m.settle(); }
  return clock(t, m);
}

const panel = (a: { m: Mounted }) => find(a.m.box, (n) => n.attributes.role === 'dialog')!;
const inPanel = (a: { m: Mounted }, name: string) => find(panel(a), (n) => n.nodeName === name)!;
const assign = async (a: Awaited<ReturnType<typeof open>>, value: string) => {
  await act(async () => { props(inPanel(a, 'SELECT')).onChange({ target: { value } }); });
  await flush();
};
const sendHint = async (a: Awaited<ReturnType<typeof open>>) => {
  await act(async () => { props(inPanel(a, 'FORM')).onSubmit({ preventDefault() {} }); });
  await flush();
};

/** Presses, waits the whole limit, sees the sentence, sees the page read again, and sees a second press send again. */
async function givesUp(a: Awaited<ReturnType<typeof open>>, path: string, read: string, act_: () => Promise<void>) {
  await act_();
  assert.equal(a.sent('POST', path), 1);
  const reads = a.sent('GET', read);
  await a.tick(SEND_LIMIT_MS - 1);
  await act_();
  assert.equal(a.sent('POST', path), 1, 'still waiting, so the second press does nothing');
  assert.ok(!a.m.view().includes(PLAIN));
  await a.tick(1);
  assert.ok(a.m.view().includes(PLAIN));
  assert.ok(!a.m.view().includes(TECH));
  assert.ok(a.sent('GET', read) > reads, 'read again');
  await act_();
  assert.equal(a.sent('POST', path), 2, 'the buttons work again');
}

test('Stop without an answer ends with the plain sentence in Simple and the technical one in Advanced', async (t) => {
  const a = await open(t, { stage: 'ready' });
  a.hold('POST /api/tasks/N-1/stop');
  a.freeze();
  await givesUp(a, '/api/tasks/N-1/stop', '/api/tasks/N-1', () => a.tap(a.button('Stop')));
  await a.advanced();
  assert.ok(a.m.view().includes(TECH));
  assert.ok(!a.m.view().includes(PLAIN));
});

for (const [name, stage, route, label] of [['Move to top', 'ready', 'top', 'Move to top'], ['Start in the detail', 'held', 'start', 'Start']] as const) {
  test(`${name} without an answer ends with the sentence and can be pressed again`, async (t) => {
    const a = await open(t, { stage });
    a.hold(`POST /api/tasks/N-1/${route}`);
    a.freeze();
    await givesUp(a, `/api/tasks/N-1/${route}`, '/api/tasks/N-1', () => a.tap(a.button(label)));
  });
}

test('Assigned to without an answer ends with the sentence and can be chosen again', async (t) => {
  const a = await open(t, { stage: 'ready' });
  a.hold('POST /api/tasks/N-1/assign');
  a.freeze();
  await givesUp(a, '/api/tasks/N-1/assign', '/api/tasks/N-1', () => assign(a, 'p1'));
});

test('a hint without an answer keeps its text and can be sent again', async (t) => {
  const a = await open(t, { stage: 'ready' });
  a.hold('POST /api/tasks/N-1/hint');
  await press(a.button('Give a hint'));
  await act(async () => { props(inPanel(a, 'INPUT')).onChange({ target: { value: 'Look at the timer' } }); });
  a.freeze();
  await givesUp(a, '/api/tasks/N-1/hint', '/api/tasks/N-1', () => sendHint(a));
  assert.equal(props(inPanel(a, 'INPUT')).value, 'Look at the timer');
});

test('Start under "Stopped by you" without an answer ends with the sentence and can be pressed again', async (t) => {
  const stopped = [{ id: 'N-1', title: 'Now playing', projectName: 'Notch', status: w('held', NOTE) }];
  const a = await open(t, { now: { cards: [], stopped } });
  a.hold('POST /api/tasks/N-1/start');
  a.freeze();
  await givesUp(a, '/api/tasks/N-1/start', '/api/now', () => a.tap(a.button('Start')));
});

for (const [name, label, route] of [['the answer to', 'Try again', 'answer'], ['dismissing', 'Dismiss', 'dismiss']] as const) {
  test(`${name} a question without a reply ends with the sentence and can be done again`, async (t) => {
    const a = await open(t, { questions: [question] });
    a.hold(`POST /api/questions/q1/${route}`);
    a.freeze();
    await givesUp(a, `/api/questions/q1/${route}`, '/api/questions', () => a.tap(a.button(label)));
  });
}

test('"Good" on a merged task ends with this sentence and never says that words are kept', async (t) => {
  const a = await open(t, { stage: 'merged' });
  a.hold('POST /api/feedback');
  a.freeze();
  await a.tap(a.button('Good'));
  await a.tick(SEND_LIMIT_MS);
  assert.ok(a.m.view().includes(PLAIN));
  assert.ok(!a.m.view().includes('words are kept'));
  await a.tap(a.button('Bad'));
  assert.equal(a.sent('POST', '/api/feedback'), 2);
});

test('the Feedback panel still says that the words are kept', async (t) => {
  forgetSends();
  connection.report(true);
  const m = await mount(t, () => createElement(Fragment, null, createElement(FeedbackPanel, { onClose: () => {} }), createElement(ToastHost)));
  m.net.on('GET /api/feedback/choices', () => ({ projects: [], tasks: [], last: null }));
  const a = clock(t, m);
  a.hold('POST /api/feedback');
  await choose(find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.value === 'good')!);
  a.freeze();
  await act(async () => { props(find(m.box, (n) => n.nodeName === 'FORM')!).onSubmit({ preventDefault() {} }); });
  await flush();
  await a.tick(SEND_LIMIT_MS);
  assert.ok(m.view().includes('Your words are kept.'));
  assert.ok(!m.view().includes(PLAIN));
});

const stoppedReply = { changeId: 'c1', note: { code: 'held_stopped', ...w('held', NOTE) } };

test('an Undo without an answer says the sentence alone and "Try again" sends it once more', async (t) => {
  const a = await open(t, { stage: 'ready' });
  a.hold('POST /api/tasks/N-1/stop');
  a.hold('POST /api/undo/c1');
  a.freeze();
  await a.tap(a.button('Stop'));
  await a.respond(stoppedReply, { 'x-change-id': 'c1' });
  await a.tap(a.button('Undo'));
  await a.tick(SEND_LIMIT_MS);
  assert.ok(a.m.view().includes(PLAIN));
  assert.ok(!a.m.view().includes('Could not undo.'));
  await a.tap(a.button('Try again'));
  assert.equal(a.sent('POST', '/api/undo/c1'), 2);
  await a.respond({ ok: true, changeId: 'c2' });
  assert.ok(a.m.view().includes('Undone.'));
});

test('an answer just before the limit counts', async (t) => {
  const a = await open(t, { stage: 'ready' });
  a.hold('POST /api/tasks/N-1/stop');
  a.freeze();
  await a.tap(a.button('Stop'));
  await a.tick(SEND_LIMIT_MS - 1);
  await a.respond(stoppedReply, { 'x-change-id': 'c1' });
  assert.ok(a.m.view().includes(NOTE));
  assert.ok(a.button('Undo'));
  assert.ok(!a.m.view().includes(PLAIN));
});

test('an answer after the limit changes nothing on the page', async (t) => {
  const a = await open(t, { stage: 'ready' });
  a.hold('POST /api/tasks/N-1/stop');
  a.freeze();
  await a.tap(a.button('Stop'));
  await a.tick(SEND_LIMIT_MS);
  await a.tick(100);
  const before = a.m.view();
  const reads = a.sent('GET', '/api/');
  await a.respond(stoppedReply, { 'x-change-id': 'c1' });
  assert.equal(a.m.view(), before);
  assert.equal(a.button('Undo'), undefined);
  assert.equal(a.sent('GET', '/api/'), reads);
});
