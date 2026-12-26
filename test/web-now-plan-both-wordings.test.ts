// Now and Plan: a refused change and a failed read carry both wordings. The mode's own one is first and the other is one
// press away, in the message at the bottom, in the line under the sample data's button and where a screen cannot be read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Fragment, act, useState } from 'react';
import type { ReactElement } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { tempDir } from './helpers/git.ts';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { Mode } from '../shared/api.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { Plan } from '../shared/plan.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import type { OpenQuestion } from '../shared/questions.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { PlanScreen } = await import('../web/src/screens/plan/PlanScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const PLAIN = 'That cannot be changed while the loop is busy.';
const TECH = 'loop_busy: attempt 7 holds the project row';
const MODES = ['simple', 'advanced'] as const;
const refuse = () => json(409, { error: PLAIN, tech: TECH });

const midnight = () => new Date().setHours(0, 0, 0, 0);
const w = (tech: string, plain: string) => ({ tech, plain });
const none = w('none', 'None.');
const board = (projects = 1): NowAnswer => ({
  projects, since: midnight(),
  cards: projects ? [{ id: 'N-1', stage: 'ready', priority: 'high', title: 'Now playing', projectName: 'Notch', status: w('waiting to start', 'Waiting for its turn.') }] : [],
  stopped: projects ? [{ id: 'N-2', title: 'Stand-in bar', projectName: 'Notch', status: w('held', 'You stopped it.') }] : [],
  red: [], moves: [],
  figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 },
});
const question: OpenQuestion = {
  id: 'q1', kind: 'question', project: 'Notch', taskId: null, taskTitle: 'Sync', blocks: null,
  body: w('attempt cap reached', 'The engineers did not get it working.'),
  choices: [{ label: 'Try again', action: 'retry', primary: true }], canDismiss: true,
};
const detail: TaskDetail = {
  id: 'N-1', stage: 'ready', priority: 'high', title: 'Now playing', projectName: 'Notch',
  status: w('waiting to start', 'Waiting for its turn.'), attempts: [], assignees: [{ value: 'auto', label: w('Automatic', 'Automatic') }], assigned: 'auto',
  reason: w('not assigned yet', 'Nobody has this task yet.'),
};
const goal = (id: string, title: string) => ({ id, title, project: null, progress: w('0/0', 'Not started'), merged: 0, total: 0 });
const PLAN: Plan = {
  goals: [goal('g1', 'Live board'), goal('g2', 'Run records')],
  ideas: [{ id: 'i1', text: 'Team presets', project: 'Notch', projectId: 'p1', state: 'new', status: null }],
  projects: [{ id: 'p1', name: 'Notch' }],
  closed: [{ id: 'g3', title: 'Old goal', project: null, state: 'done' }],
};

type Routes = Record<string, () => Response | object>;

/** Draws a screen next to the messages, with the server's answers in place before it first reads. */
async function screen(t: TestContext, mode: Mode, element: () => ReactElement | null, routes: Routes) {
  let show: () => void = () => {};
  function Later() {
    const [on, set] = useState(false);
    show = () => set(true);
    return on ? createElement(element) : null;
  }
  const router = createMemoryRouter([{ path: '*', element: createElement(Later) }]);
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me: { user: { id: 'u', name: 'O' }, mode, setup: 'guided' } });
  for (const [key, answer] of Object.entries(routes)) m.net.on(key, answer);
  await act(async () => { setMe(m.net.me); show(); });
  await m.settle();
  return m;
}

const now = (t: TestContext, mode: Mode, routes: Routes = {}) => screen(t, mode, NowScreen, {
  [`GET /api/now?since=${midnight()}`]: () => board(),
  'GET /api/questions': () => ({ questions: [question] }),
  'GET /api/tasks/N-1': () => detail,
  ...routes,
});
const plan = (t: TestContext, mode: Mode, routes: Routes = {}) => screen(t, mode, PlanScreen, {
  'GET /api/plan': () => PLAN,
  'GET /api/queue': () => ({ tasks: [] }),
  ...routes,
});

const all = (n: Node_) => n.all() as Node_[];
const alerts = (m: Mounted) => all(m.box).filter((n) => n.attributes.role === 'alert');
const wording = (n: Node_) => find(n, (b) => b.nodeName === 'BUTTON' && /^(Show|Hide) /.test(b.textContent));
const other = (n: Node_) => find(n, (b) => 'data-other' in b.attributes);
const named = (m: Mounted, label: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label);
const button = (m: Mounted, label: string) => byText(m.box, 'button', label);

/** The one alert on the page offers both wordings: the mode's own first, the other after one press. */
async function both(m: Mounted, mode: Mode, plain = PLAIN, tech = TECH) {
  assert.equal(alerts(m).length, 1, m.view());
  const box = alerts(m)[0]!;
  const [first, second] = mode === 'simple' ? [plain, tech] : [tech, plain];
  assert.ok(box.textContent.includes(first), box.textContent);
  assert.equal(box.textContent.includes(second), false, 'the other wording is not shown yet');
  const open = wording(box)!;
  assert.equal(open.textContent, mode === 'simple' ? 'Show technical detail' : 'Show plain wording');
  await press(open);
  assert.equal(other(box)?.textContent, second);
}

const REFUSALS: { name: string; draw: typeof now; before?: Routes; write: string; send: (m: Mounted) => Promise<unknown> }[] = [
  { name: 'answering a question', draw: now, write: 'POST /api/questions/q1/answer', send: (m) => press(button(m, 'Try again')) },
  { name: 'Move to top', draw: now, write: 'POST /api/tasks/N-1/top',
    send: async (m) => {
      await press(find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes('Now playing')));
      await m.settle();
      await press(button(m, 'Move to top'));
    } },
  { name: 'Start under "Stopped by you"', draw: now, write: 'POST /api/tasks/N-2/start', send: (m) => press(named(m, 'Start: Stand-in bar')) },
  { name: 'filling the sample data', draw: now, before: { [`GET /api/now?since=${midnight()}`]: () => board(0) }, write: 'POST /api/sample', send: (m) => press(button(m, 'Fill with sample data')) },
  { name: 'removing the sample data', draw: now, before: { 'GET /api/sample': () => ({ present: true, projects: 1 }) }, write: 'DELETE /api/sample', send: (m) => press(button(m, 'Remove sample data')) },
  { name: 'adding a goal', draw: plan, write: 'POST /api/goals',
    send: async (m) => {
      const input = find(m.box, (n) => n.nodeName === 'INPUT')!;
      await act(async () => { props(input).onChange({ target: { value: 'Ship it' }, currentTarget: { value: 'Ship it' } }); });
      const form = find(m.box, (n) => n.nodeName === 'FORM')!;
      await act(async () => { props(form).onSubmit({ preventDefault() {} }); });
    } },
  { name: 'renaming a goal', draw: plan, write: 'PATCH /api/goals/g1',
    send: async (m) => {
      await press(named(m, 'Rename: Live board'));
      const form = () => find(m.box, (n) => n.nodeName === 'FORM' && n.textContent.includes('New name'))!;
      const input = find(form(), (n) => n.nodeName === 'INPUT')!;
      await act(async () => { props(input).onChange({ target: { value: 'Live wall' }, currentTarget: { value: 'Live wall' } }); });
      await act(async () => { props(form()).onSubmit({ preventDefault() {} }); });
    } },
  { name: 'moving a goal', draw: plan, write: 'POST /api/goals/g1/move', send: (m) => press(named(m, 'Move down: Live board')) },
  { name: 'closing a goal', draw: plan, write: 'PATCH /api/goals/g1', send: (m) => press(named(m, 'Mark done: Live board')) },
  { name: 'dropping an idea', draw: plan, write: 'POST /api/ideas/i1/drop', send: (m) => press(named(m, 'Drop: Team presets')) },
  { name: 'opening a closed goal again', draw: plan, write: 'PATCH /api/goals/g3',
    send: async (m) => {
      await press(button(m, 'Show 1 closed goal'));
      await press(named(m, 'Open again: Old goal'));
    } },
];

for (const r of REFUSALS) {
  for (const mode of MODES) {
    test(`${r.name}, ${mode}: the refusal offers both wordings`, async (t) => {
      const m = await r.draw(t, mode, { ...r.before, [r.write]: refuse });
      await r.send(m);
      await m.settle();
      assert.ok(m.net.sent.some((s) => `${s.method} ${s.path}` === r.write), 'it was sent');
      await both(m, mode);
    });
  }

  test(`${r.name}: a refusal without a technical text is one sentence with no button`, async (t) => {
    const m = await r.draw(t, 'advanced', { ...r.before, [r.write]: () => json(409, { error: PLAIN }) });
    await r.send(m);
    await m.settle();
    assert.equal(alerts(m).length, 1, m.view());
    assert.equal(alerts(m)[0]!.textContent.replace(/×$/, ''), PLAIN);
    assert.equal(wording(alerts(m)[0]!), undefined);
  });
}

const READS: { name: string; draw: typeof now; read: string; answer: () => object; content: string }[] = [
  { name: 'Now', draw: now, read: `GET /api/now?since=${midnight()}`, answer: () => board(), content: 'Now playing' },
  { name: 'the questions', draw: now, read: 'GET /api/questions', answer: () => ({ questions: [question] }), content: 'Sync' },
  { name: 'the plan', draw: plan, read: 'GET /api/plan', answer: () => PLAN, content: 'Live board' },
  { name: 'the queue', draw: plan, read: 'GET /api/queue', answer: () => ({ tasks: [] }), content: 'Live board' },
];

for (const r of READS) {
  for (const mode of MODES) {
    test(`a failed first read of ${r.name}, ${mode}: both wordings, and "Try again" brings the content`, async (t) => {
      let broken = true;
      const m = await r.draw(t, mode, { [r.read]: () => (broken ? refuse() : r.answer()) });
      assert.equal(m.view().includes(r.content), false);
      await both(m, mode);
      broken = false;
      await press(button(m, 'Try again'));
      await m.settle();
      assert.ok(m.view().includes(r.content), m.view());
      assert.equal(alerts(m).length, 0);
    });
  }
}

for (const mode of MODES) {
  test(`a card that cannot be read, ${mode}: the message offers both wordings`, async (t) => {
    const m = await now(t, mode, { 'GET /api/tasks/N-1': refuse });
    await press(find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes('Now playing')));
    await m.settle();
    await both(m, mode);
  });
}

for (const write of ['POST /api/sample', 'DELETE /api/sample']) {
  test(`${write} refused: the line has the keyboard when it appears, and keeps it inside`, async (t) => {
    const fill = write.startsWith('POST');
    const m = await now(t, 'simple', {
      ...(fill ? { [`GET /api/now?since=${midnight()}`]: () => board(0) } : { 'GET /api/sample': () => ({ present: true, projects: 1 }) }),
      [write]: refuse,
    });
    await press(button(m, fill ? 'Fill with sample data' : 'Remove sample data'));
    await m.settle();
    const line = alerts(m)[0]!;
    assert.ok((document.activeElement as unknown) === line, 'the line has the keyboard');
    await press(wording(line));
    assert.ok(line.contains(document.activeElement), 'the keyboard stays in the line');
  });
}

/** Every source file under a folder, real subfolders included. A name that begins with a dot is not source. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith('.'))
    .flatMap((entry) => (entry.isDirectory() ? sourceFiles(`${dir}/${entry.name}`) : [`${dir}/${entry.name}`]));
}

test('Now and Plan no longer show the plain sentence alone', () => {
  for (const dir of ['web/src/screens/now', 'web/src/screens/plan']) {
    const files = sourceFiles(dir);
    assert.ok(files.length > 0, `${dir} has source files`);
    for (const file of files) {
      assert.equal(readFileSync(file, 'utf8').includes('toast((x as Error).message'), false, file);
    }
  }
});

test('the source files of a folder: real subfolders are read, names that begin with a dot are not', (t) => {
  const root = tempDir('vibmngr-sources-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  put('Top.tsx', 'export {};');
  put('parts/deeper/Deep.tsx', 'toast((x as Error).message);');
  put('.claude/settings.json', '{}');
  put('.hidden.ts', 'export {};');
  mkdirSync(join(root, '.stray'));

  const files = sourceFiles(root).sort();

  assert.deepEqual(files, [`${root}/Top.tsx`, `${root}/parts/deeper/Deep.tsx`]);
  assert.deepEqual(files.filter((file) => readFileSync(file, 'utf8').includes('toast((x as Error).message')), [`${root}/parts/deeper/Deep.tsx`]);
});
