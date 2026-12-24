// A message on Now that offers Undo shows only the wording of the person's mode and follows a switch of the mode, with no
// detail button. A note with one wording reads the same in both modes, and each stopped task sends its own Start.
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

const midnight = () => new Date().setHours(0, 0, 0, 0);
const w = (tech: string, plain: string) => ({ tech, plain });
const none = w('none', 'None.');
const NOTE = w('recorded: the press', 'Your press was kept.');
const stoppedTask = (id: string, title: string) => ({ id, title, projectName: 'Notch', status: w('held: stopped', 'You stopped this task.') });
const now: NowAnswer = {
  projects: 1, since: midnight(), red: [], moves: [],
  cards: [{ id: 'N-1', stage: 'ready', priority: 'high', title: 'Now playing', projectName: 'Notch', status: w('waiting', 'Waiting for its turn.') }],
  stopped: [stoppedTask('N-2', 'Volume'), stoppedTask('N-3', 'Battery')],
  figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 },
};
const detail = (stage: Stage): TaskDetail => ({
  id: 'N-1', stage, priority: 'high', title: 'Now playing', projectName: 'Notch', status: w('waiting', 'Waiting for its turn.'), attempts: [],
  assignees: [{ value: 'auto', label: w('Automatic', 'Automatic') }, { value: 'p1', label: w('Ada', 'Ada') }], assigned: 'auto',
  reason: w('not assigned', 'Nobody has this task yet.'), ...(stage === 'held' ? { canStart: true as const } : {}),
});
const question: OpenQuestion = {
  id: 'q1', kind: 'question', project: 'Notch', taskId: null, taskTitle: 'q1', blocks: null, body: w('cap', 'It did not work.'),
  choices: [{ label: 'Try again', action: 'retry', primary: true }], canDismiss: true,
};

const flush = async () => { for (let i = 0; i < 20; i++) await act(async () => { await new Promise<void>((r) => setImmediate(r)); }); };

interface Options { mode?: Mode; stage?: Stage; note?: { plain: string; tech?: string }; changeId?: string | null; undo?: () => Response; hold?: boolean }

/** Now with one card, two stopped tasks and one question. With a `stage`, the card's detail is open. */
async function open(t: TestContext, o: Options = {}) {
  clearToasts();
  connection.report(true);
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  m.net.on(`GET /api/now?since=${midnight()}`, () => now);
  m.net.on('GET /api/questions', () => ({ questions: [question] }));
  m.net.on('GET /api/tasks/N-1', () => detail(o.stage ?? 'ready'));
  const changeId = o.changeId === undefined ? 'c1' : o.changeId;
  const note = { code: 'n', ...(o.note ?? NOTE) };
  const held: ((r: Response) => void)[] = [];
  const accepted = () => new Response(JSON.stringify({ changeId, note }), { status: 200, headers: changeId ? { 'x-change-id': changeId } : {} });
  for (const path of ['tasks/N-1/top', 'tasks/N-1/assign', 'tasks/N-1/hint', 'tasks/N-1/stop', 'tasks/N-1/start', 'tasks/N-2/start', 'tasks/N-3/start', 'questions/q1/answer']) {
    m.net.on(`POST /api/${path}`, () => (o.hold ? new Promise<Response>((r) => { held.push(r); }) : accepted()));
  }
  m.net.on('POST /api/undo/c1', () => o.undo ? o.undo() : { ok: true, changeId: 'c2' });
  await setMode(o.mode ?? 'simple');
  await m.settle();
  await act(async () => refreshAll()); // the first read ran before the answers above were in place
  await m.settle();
  if (o.stage) { await press(find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes('Now playing'))!); await m.settle(); }
  return { m, held, accepted };
}
type Page = { m: Mounted };

async function setMode(mode: Mode) { await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' })); }
const tap = async (n: Node_ | undefined) => { await press(n); await flush(); };
const button = (p: Page, label: string) => byText(p.m.box, 'button', label);
const inPanel = (p: Page, name: string) => find(find(p.m.box, (n) => n.attributes.role === 'dialog')!, (n) => n.nodeName === name)!;
/** The messages at the bottom of the screen. */
const messages = (p: Page) => (p.m.box.all() as Node_[]).filter((n) => n.attributes['aria-live'] === 'polite' && n.attributes.class?.includes('fixed'))
  .flatMap((host) => (host.all() as Node_[]).filter((n) => ['status', 'alert'].includes(n.attributes.role!)));
const buttonsIn = (n: Node_) => (n.all() as Node_[]).filter((b) => b.nodeName === 'BUTTON').map((b) => b.textContent);
const posts = (p: Page) => p.m.net.sent.filter((s) => s.method === 'POST').map((s) => s.path.replace('/api/', ''));
const startOf = (p: Page, title: string) => find(p.m.box, (n) => n.attributes['aria-label'] === `Start: ${title}`);

/** The one message on screen: exactly this sentence, with Undo and the close button and nothing else. */
function undoLine(p: Page, sentence: string) {
  const all = messages(p);
  assert.equal(all.length, 1, p.m.view());
  assert.equal(all[0].textContent, `${sentence}Undo×`);
  assert.deepEqual(buttonsIn(all[0]), ['Undo', '×']);
}

const PRESSES: { name: string; stage?: Stage; go: (p: Page) => Promise<void> }[] = [
  { name: 'Move to top', stage: 'ready', go: (p) => tap(button(p, 'Move to top')) },
  { name: 'Assigned to', stage: 'ready', go: async (p) => { await act(async () => { props(inPanel(p, 'SELECT')).onChange({ target: { value: 'p1' } }); }); await flush(); } },
  {
    name: 'Give a hint', stage: 'ready', go: async (p) => {
      await tap(button(p, 'Give a hint'));
      await act(async () => { props(inPanel(p, 'INPUT')).onChange({ target: { value: 'Look at the timer' } }); });
      await act(async () => { props(inPanel(p, 'FORM')).onSubmit({ preventDefault() {} }); });
      await flush();
    },
  },
  { name: 'Stop', stage: 'ready', go: (p) => tap(button(p, 'Stop')) },
  { name: 'Start in the detail', stage: 'held', go: (p) => tap(find(find(p.m.box, (n) => n.attributes.role === 'dialog')!, (n) => n.nodeName === 'BUTTON' && n.textContent === 'Start')) },
  { name: 'Start in the stopped list', go: (p) => tap(startOf(p, 'Volume')) },
];

for (const press_ of PRESSES) {
  for (const [mode, sentence] of [['simple', NOTE.plain], ['advanced', NOTE.tech]] as const) {
    test(`${press_.name}: the message with Undo is in the ${mode} wording only`, async (t) => {
      const p = await open(t, { mode, stage: press_.stage });
      await press_.go(p);
      undoLine(p, sentence);
    });
  }
}

test('an open message changes with the mode, and Undo still works', async (t) => {
  const p = await open(t, { stage: 'ready' });
  await tap(button(p, 'Stop'));
  undoLine(p, NOTE.plain);
  await setMode('advanced');
  undoLine(p, NOTE.tech);
  await setMode('simple');
  undoLine(p, NOTE.plain);
  await setMode('advanced');
  await tap(button(p, 'Undo'));
  assert.deepEqual(posts(p), ['tasks/N-1/stop', 'undo/c1']);
});

test('the message of an answered question changes with the mode too, and Undo still works', async (t) => {
  const p = await open(t);
  await tap(button(p, 'Try again'));
  undoLine(p, `Answered: Try again. ${NOTE.plain}`);
  await setMode('advanced');
  undoLine(p, `question closed: the choice "Try again" was recorded as its answer ${NOTE.tech}`);
  await tap(button(p, 'Undo'));
  assert.deepEqual(posts(p), ['questions/q1/answer', 'undo/c1']);
});

test('a note without a technical wording shows its plain sentence in both modes', async (t) => {
  for (const press_ of [PRESSES[3], PRESSES[5]]) {
    const p = await open(t, { stage: press_.stage, note: { plain: NOTE.plain } });
    await press_.go(p);
    undoLine(p, NOTE.plain);
    await setMode('advanced');
    undoLine(p, NOTE.plain);
  }
});

test('an answer with no change to take back shows the note without Undo', async (t) => {
  for (const press_ of [PRESSES[3], PRESSES[5]]) {
    const p = await open(t, { stage: press_.stage, changeId: null });
    await press_.go(p);
    assert.equal(messages(p).length, 1);
    assert.ok(messages(p)[0].textContent.startsWith(NOTE.plain), p.m.view());
    assert.equal(button(p, 'Undo'), undefined);
  }
  const p = await open(t, { changeId: null });
  await tap(button(p, 'Try again'));
  assert.ok(messages(p)[0].textContent.startsWith(`Answered: Try again. ${NOTE.plain}`), p.m.view());
  assert.equal(button(p, 'Undo'), undefined);
});

test('a refused Undo still has both wordings, with its detail button', async (t) => {
  const why = w('undo refused: changed since', 'This was changed since, so it stays.');
  const p = await open(t, { undo: () => new Response(JSON.stringify({ error: why.plain, tech: why.tech }), { status: 409 }) });
  await tap(startOf(p, 'Volume'));
  await tap(button(p, 'Undo'));
  const all = messages(p);
  assert.equal(all.length, 1, p.m.view());
  assert.ok(all[0].textContent.startsWith(`Could not undo. ${why.plain}`));
  await tap(byText(messages(p)[0], 'button', 'Show technical detail'));
  assert.ok(messages(p)[0].textContent.includes(`Could not undo. ${why.tech}`));
});

test('while one Start has no answer, Start on another task is sent, and a double press sends one', async (t) => {
  const p = await open(t, { hold: true });
  await tap(startOf(p, 'Volume'));
  await tap(startOf(p, 'Volume'));
  assert.deepEqual(posts(p), ['tasks/N-2/start']);
  await tap(startOf(p, 'Battery'));
  assert.deepEqual(posts(p), ['tasks/N-2/start', 'tasks/N-3/start']);
  while (p.held.length) await act(async () => { p.held.shift()!(p.accepted()); });
  await flush();
});
