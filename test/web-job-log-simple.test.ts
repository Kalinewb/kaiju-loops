// In Simple mode (and in "One view for everyone") the log's raw text is not drawn until "Show technical detail".
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, Fragment } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { Mode } from '../shared/api.ts';
import type { JobLog } from '../shared/job-log.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { TaskDetail } from '../shared/task-detail.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { setView } = await import('../web/src/lib/view.ts');

const midnight = () => new Date().setHours(0, 0, 0, 0);
const w = (tech: string, plain: string) => ({ tech, plain });
const none = w('none', 'None.');
const board: NowAnswer = {
  projects: 1, since: midnight(),
  cards: [{ id: 'N-1', stage: 'ready', priority: 'high', title: 'Now playing', projectName: 'Notch', status: w('waiting to start', 'Waiting for its turn.') }],
  red: [], moves: [],
  figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 },
};
const detail: TaskDetail = {
  id: 'N-1', stage: 'ready', priority: 'high', title: 'Now playing', projectName: 'Notch',
  status: w('waiting to start', 'Waiting for its turn.'), attempts: [],
  assignees: [{ value: 'auto', label: w('Automatic', 'Automatic (the lead decides)') }], assigned: 'auto',
  reason: w('not assigned yet', 'Nobody has this task yet.'), logJob: 'j1',
};

/** Opens the card and its log; returns the log's own section, since the card's texts have buttons of the same name. */
async function open(t: TestContext, log: JobLog, { mode = 'simple', oneView = false }: { mode?: Mode; oneView?: boolean } = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  if (oneView) { t.after(() => setView('modes')); await act(async () => setView('one')); }
  m.net.on(`GET /api/now?since=${midnight()}`, () => board);
  m.net.on('GET /api/tasks/N-1', () => detail);
  m.net.on('GET /api/jobs/j1/log', () => log);
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }));
  await m.settle();
  await act(async () => { const { refreshAll } = await import('../web/src/lib/resource.ts'); refreshAll(); });
  await m.settle();
  await press(find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes('Now playing')));
  await m.settle();
  await press(byText(m.box, 'button', 'Open the log'));
  await m.settle();
  const section = () => find(m.box, (n) => n.attributes['aria-label'] === 'The log')!;
  return {
    settle: m.settle,
    said: (s: string) => section().textContent.includes(s),
    button: (label: string): Node_ | undefined => byText(section(), 'button', label),
    pre: () => find(section(), (n) => n.attributes['aria-label'] === 'Log text'),
  };
}
const ended: JobLog = { text: 'line one', from: 0, size: 8, done: true };

/** The text is absent until the press, shown after it, and gone after the next one. */
async function hiddenUntilPressed(l: Awaited<ReturnType<typeof open>>) {
  assert.ok(!l.said('line one'));
  assert.ok(!l.pre());
  const show = l.button('Show technical detail');
  assert.ok(show?.attributes['aria-expanded'] === 'false');
  await press(show);
  await l.settle();
  assert.ok(l.said('line one'));
  assert.ok(l.pre());
  const hide = l.button('Hide technical detail');
  assert.ok(hide?.attributes['aria-expanded'] === 'true');
  await press(hide);
  await l.settle();
  assert.ok(!l.said('line one'));
  assert.ok(!l.pre());
  assert.ok(l.button('Show technical detail'));
}

test('Simple: the log text is not drawn until Show technical detail, and Hide takes it away', async (t) => {
  const l = await open(t, ended);
  assert.ok(l.button('Close'));
  await hiddenUntilPressed(l);
});

test('Simple: "Only the end of the log is shown." comes with the text', async (t) => {
  const l = await open(t, { text: 'tail', from: 500, size: 504, done: true });
  assert.ok(!l.said('Only the end'));
  await press(l.button('Show technical detail'));
  await l.settle();
  assert.ok(l.said('Only the end of the log is shown.'));
  assert.ok(l.said('tail'));
});

test('Simple: an empty running log says both sentences at once, with nothing to show', async (t) => {
  const l = await open(t, { text: '', from: 0, size: 0, done: false });
  assert.ok(l.said('Nothing has been sent from the machine yet.'));
  assert.ok(l.said('The attempt is still running: press Open the log again to read more.'));
  assert.ok(!l.button('Show technical detail'));
});

test('One view for everyone hides the log even for someone on Advanced', async (t) => {
  await hiddenUntilPressed(await open(t, ended, { mode: 'advanced', oneView: true }));
});

test('Advanced: the text shows at once, with no extra button', async (t) => {
  const l = await open(t, ended, { mode: 'advanced' });
  assert.ok(l.said('line one'));
  assert.ok(l.pre());
  assert.ok(!l.button('Show technical detail'));
});
