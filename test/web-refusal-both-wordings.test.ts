// A refusal shown as a message at the bottom of the screen carries both wordings: on Approvals, the loop's settings, Stage
// and risk and the Loops screen, after a failed Undo and for a preference that was not saved. A success stays one sentence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import type { ReactElement } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { Mode } from '../shared/api.ts';
import type { LoopEntry } from '../shared/loops.ts';

const { Approvals } = await import('../web/src/screens/loop/Approvals.tsx');
const { LoopSettings } = await import('../web/src/screens/loop/LoopSettings.tsx');
const { StageRisk } = await import('../web/src/screens/loop/StageRisk.tsx');
const { LoopsScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe, patchPrefs, patchPrefsRecorded } = await import('../web/src/lib/me.ts');
const { offerUndo, undoChange } = await import('../web/src/lib/undo.ts');

const PLAIN = 'That cannot be changed while the loop is busy.';
const TECH = 'loop_busy: attempt 7 holds the project row';
const refuse = () => json(409, { error: PLAIN, tech: TECH });
const OFFLINE = "Can't reach VibMngr right now. Check your connection, then try again.";

/** Draws `element` next to the messages, with the server's answers in place before it first reads. */
async function screen(t: TestContext, mode: Mode, element: () => ReactElement | null, routes: Record<string, () => Response | object>) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? element() : null; }
  const m = await mount(t, () => createElement(Fragment, null, createElement(Later), createElement(ToastHost)));
  for (const [key, answer] of Object.entries(routes)) m.net.on(key, answer);
  await act(async () => { setMe({ user: { id: 'u1', name: 'Owner' }, mode, setup: 'all' }); show(true); });
  await m.settle();
  return m;
}

const all = (m: Mounted) => m.box.all() as Node_[];
const messages = (m: Mounted) => all(m).filter((n) => (n.attributes.role === 'alert' || n.attributes.role === 'status') && !!find(n, (b) => b.attributes['aria-label'] === 'Dismiss'));
const message = (m: Mounted) => { const list = messages(m); assert.equal(list.length, 1, 'one message'); return list[0]!; };
const wording = (n: Node_) => find(n, (b) => b.nodeName === 'BUTTON' && /^(Show|Hide) /.test(b.textContent));
const other = (n: Node_) => find(n, (b) => 'data-other' in b.attributes);
/** What the message says before anything is opened: its text without the wording button and the dismiss button. */
const said = (n: Node_) => n.textContent.replace(/(Show|Hide) (technical detail|plain wording)/, '').replace(/(Undo|Try again)?×$/, '');

/** Makes the refusal under a fake clock, so a closing timer set for its message would be one the test can run out. The
 *  screen cannot be settled while that clock stands still: this waits for the refusal's message itself. */
async function refused(t: TestContext, m: Mounted, send: () => Promise<unknown>) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await send();
  const shown = () => messages(m).some((n) => n.attributes.role === 'alert');
  for (let i = 0; i < 500 && !shown(); i++) await act(() => new Promise<void>((r) => { setImmediate(r); }));
}

/** The message holds both wordings: the mode's own one first, the other after one press. It stays while that is open,
 *  and closes on Dismiss. */
async function both(t: TestContext, m: Mounted, mode: Mode, plain: string, tech: string) {
  const box = message(m);
  assert.equal(box.attributes.role, 'alert');
  const [first, second] = mode === 'simple' ? [plain, tech] : [tech, plain];
  assert.equal(said(box), first);
  assert.equal(box.textContent.includes(second), false, 'the other wording is not shown yet');
  const open = wording(box)!;
  assert.equal(open.textContent, mode === 'simple' ? 'Show technical detail' : 'Show plain wording');
  await press(open);
  assert.equal(other(message(m))?.textContent, second);
  assert.equal(props(wording(message(m))!)['aria-expanded'], true);
  await act(async () => { t.mock.timers.tick(60_000); });
  assert.equal(other(message(m))?.textContent, second, 'still open a minute later');
  await press(find(message(m), (b) => b.attributes['aria-label'] === 'Dismiss'));
  assert.equal(messages(m).length, 0);
}

/** One sentence and no wording button. */
function one(m: Mounted, sentence: string) {
  const box = message(m);
  assert.equal(said(box), sentence);
  assert.equal(wording(box), undefined);
}

// The four screens: how each is drawn, what makes it send a change, and what it says when the change is kept.
const loop: LoopEntry = { project_id: 'p1', name: 'Notch', stage: 'development', setup_state: 'ready', state: 'setting_up', engineers_max: 2, machine: 'Laptop', reason: { code: 'loop_stopped_ready', tech: 'stopped · ready', plain: 'Stopped: ready to start.' } };
const SETTINGS = { values: { preset_id: 'small', goal: 'steady', finish_by: null, week_share: 50, engineers_max: 2, max_attempts: 3, batch_merges: 5, batch_age_s: 21600 }, choices: { presets: [{ value: 'small', label: 'Small team' }] } };
const highRisk = (m: Mounted) => find(find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent.trim() === 'High-risk changes')!, (n) => n.nodeName === 'INPUT')!;
const radio = (m: Mounted, value: string) => find(m.box, (n) => n.nodeName === 'INPUT' && props(n).value === value)!;

const SCREENS: { name: string; element: () => ReactElement; reads: Record<string, () => object>; write: string; act: (m: Mounted) => Promise<void>; done: string; reply?: object; stored?: (m: Mounted) => void }[] = [
  {
    name: 'Approvals', element: () => createElement(Approvals, { project: 'p1' }),
    reads: { 'GET /api/projects/p1/approvals': () => ({ approvals: [] }) },
    write: 'PATCH /api/projects/p1/approvals', done: 'Changed what waits for your OK.',
    act: (m) => act(async () => { props(highRisk(m)).onChange({ target: { checked: true }, currentTarget: { checked: true } }); }),
    stored: (m) => assert.equal(props(highRisk(m)).checked, false),
  },
  {
    name: 'LoopSettings', element: () => createElement(LoopSettings, { project: 'p1' }),
    reads: { 'GET /api/loops/p1/settings': () => SETTINGS },
    write: 'PATCH /api/loops/p1/settings', done: 'Changed the goal.',
    act: (m) => choose(radio(m, 'fast')),
  },
  {
    name: 'StageRisk', element: () => createElement(StageRisk, { project: 'p1' }),
    reads: { 'GET /api/projects': () => ({ projects: [{ id: 'p1', setup_state: 'ready', values: { stage: 'development' } }], choices: { machines: [] } }) },
    write: 'PATCH /api/projects/p1', done: 'Changed how careful the loop is.',
    act: (m) => choose(radio(m, 'maintained')),
    stored: (m) => { assert.equal(props(radio(m, 'development')).checked, true); assert.equal(props(radio(m, 'maintained')).checked, false); },
  },
  {
    name: 'Loops', element: () => createElement(RouterProvider, { router: createMemoryRouter([{ path: '/', element: createElement(LoopsScreen) }]) }),
    reads: { 'GET /api/loops': () => ({ loops: [loop] }), 'GET /api/projects': () => ({ projects: [], choices: { machines: [] } }) },
    write: 'POST /api/loops/p1/start', done: 'Notch is running.', reply: { ...loop, state: 'running' },
    act: (m) => press(byText(m.box, 'button', 'Start')),
  },
];

for (const s of SCREENS) {
  for (const mode of ['simple', 'advanced'] as const) {
    test(`${s.name}, ${mode}: a refusal carries both wordings and the message stays until dismissed`, async (t) => {
      const m = await screen(t, mode, s.element, { ...s.reads, [s.write]: refuse });
      await refused(t, m, () => s.act(m));
      s.stored?.(m);
      await both(t, m, mode, PLAIN, TECH);
    });
  }

  test(`${s.name}: a refusal without a technical text, and a lost connection, are one sentence`, async (t) => {
    let answer: () => Response = () => json(409, { error: PLAIN });
    const m = await screen(t, 'simple', s.element, { ...s.reads, [s.write]: () => answer() });
    await s.act(m);
    await m.settle();
    one(m, PLAIN);
    await press(find(message(m), (b) => b.attributes['aria-label'] === 'Dismiss'));
    answer = () => { throw new Error('the line is down'); };
    await s.act(m);
    await m.settle();
    one(m, OFFLINE);
  });

  test(`${s.name}: a change that is kept is one sentence with Undo`, async (t) => {
    const m = await screen(t, 'advanced', s.element, { ...s.reads, [s.write]: () => new Response(JSON.stringify(s.reply ?? {}), { status: 200, headers: { 'x-change-id': 'c1' } }) });
    await s.act(m);
    await m.settle();
    one(m, s.done);
    assert.ok(byText(message(m), 'button', 'Undo'));
  });
}

for (const mode of ['simple', 'advanced'] as const) {
  test(`${mode}: a failed Undo says "Could not undo." before both wordings, and a server fault can be tried again`, async (t) => {
    const m = await screen(t, mode, () => null, { 'POST /api/undo/c1': () => json(500, { error: PLAIN, tech: TECH }) });
    await refused(t, m, async () => {
      await act(async () => { offerUndo('Changed.', () => undoChange('c1')); });
      one(m, 'Changed.');
      await press(byText(m.box, 'button', 'Undo'));
    });
    assert.ok(byText(message(m), 'button', 'Try again'));
    await both(t, m, mode, `Could not undo. ${PLAIN}`, `Could not undo. ${TECH}`);
  });

  for (const [name, save] of [['patchPrefs', patchPrefs], ['patchPrefsRecorded', patchPrefsRecorded]] as const) {
    test(`${mode}: ${name} refused says "Not saved." before both wordings`, async (t) => {
      const m = await screen(t, mode, () => null, { 'PATCH /api/me/prefs': refuse });
      await refused(t, m, () => act(async () => { await save({ setup: 'guided' }); }));
      await both(t, m, mode, `Not saved. ${PLAIN}`, `Not saved. ${TECH}`);
    });
  }
}

test('a failed Undo and an unsaved preference without a technical text are one sentence', async (t) => {
  const m = await screen(t, 'simple', () => null, { 'PATCH /api/me/prefs': () => json(400, { error: PLAIN }), 'POST /api/undo/c1': () => { throw new Error('the line is down'); } });
  await act(async () => { await patchPrefs({ setup: 'guided' }); });
  one(m, `Not saved. ${PLAIN}`);
  await press(find(message(m), (b) => b.attributes['aria-label'] === 'Dismiss'));
  await act(async () => { offerUndo('Changed.', () => undoChange('c1')); });
  await press(byText(m.box, 'button', 'Undo'));
  await m.settle();
  one(m, `Could not undo. ${OFFLINE}`);
});
