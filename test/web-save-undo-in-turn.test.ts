// Undo in "What waits for your OK" waits its turn among the ticks: it is sent after the saves made before it, and a tick
// made after it is sent once it is answered, so an undone box does not come back and a kept one does not vanish.
// State transition testing: an Undo waits, is on its way, is accepted, refused or lost.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { screenSettler } from './helpers/settle.ts';

const { LoopChecksScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const APPROVALS = '/api/projects/p1/approvals';
const LABELS = ['Every change', 'High-risk changes', 'Changes in a sensitive area'];
const PLAIN = 'This was changed again after that, so undoing it now would lose the newer change. Nothing was changed.';
const TECH = 'undo refused: row of project_approvals was changed after the change';
const OFFLINE = "Can't reach VibMngr right now. Check your connection, then try again.";

/** How a held request is let through: as the server would answer it, refused, or lost on the way. */
type How = 'refused' | 'lost';

/** The Loop page of a project with nothing ticked. Every save and every Undo waits until `answer` lets it through. The
 *  fake server refuses an Undo when the stored list is no longer what that change left, as the real one does. */
async function loop(t: TestContext) {
  const router = createMemoryRouter([
    { path: '/loop/:project/checks', element: createElement(Fragment, null, createElement(LoopChecksScreen), createElement(ToastHost)) },
    { path: '/elsewhere', element: createElement(Fragment, null, createElement('h1', null, 'Elsewhere'), createElement(ToastHost)) },
  ], { initialEntries: ['/loop/p1/checks'] });
  let show: () => void = () => {};
  function Later() { const [on, set] = useState(false); show = () => set(true); return on ? createElement(RouterProvider, { router }) : null; }
  const m = await mount(t, () => createElement(Later));
  const state = { stored: [] as string[] };
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p1', setup_state: 'ready', values: { stage: 'development' } }], choices: { machines: [] } }));
  m.net.on('GET /api/loops/p1/settings', () => ({ values: { preset_id: 'product', goal: 'steady', engineers_max: 2 }, choices: { presets: [{ value: 'product', label: 'Product team' }] } }));
  m.net.on(`GET ${APPROVALS}`, () => ({ approvals: state.stored }));
  m.net.on('GET /api/projects/p1/checks', () => ({ static: [], full: [], timeout_s: 600 }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: [], choices: { providers: [] } }));
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(); });
  await m.settle();

  const waiting: ((how?: How) => void)[] = [];
  const hold = (reply: (how?: How) => Response) => new Promise<Response>((done, lost) => {
    waiting.push((how) => (how === 'lost' ? lost(new TypeError('offline')) : done(reply(how))));
  }) as unknown as Response;
  const changes: { before: string[]; after: string[] }[] = [];
  m.net.on(`PATCH ${APPROVALS}`, (body: any) => hold(() => {
    const n = changes.length;
    changes.push({ before: state.stored, after: body.approvals });
    state.stored = body.approvals;
    m.net.on(`POST /api/undo/c${n}`, () => hold((how) => {
      const c = changes[n]!;
      if (how === 'refused' || JSON.stringify(c.after) !== JSON.stringify(state.stored)) return json(409, { error: PLAIN, tech: TECH });
      state.stored = c.before;
      return json(200, { changeId: `u${n}`, table: 'project_approvals' });
    }));
    return new Response('{}', { status: 200, headers: { 'x-change-id': `c${n}` } });
  }));

  // A settler made now does not wait for a request that the test is already holding back.
  const settleRest = () => screenSettler(m.box, { quietMs: 40 })();
  const answer = async (n: number, how?: How) => {
    await act(async () => { waiting[n]!(how); });
    // The list is read again a moment after a change.
    await act(() => new Promise<void>((done) => setTimeout(done, 120)));
    await settleRest();
  };

  const all = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
  const section = () => all(m.box, 'SECTION').find((s) => all(s, 'H2').some((h) => h.textContent === 'What waits for your OK'))!;
  const box = (label: string) => find(all(section(), 'LABEL').find((l) => l.textContent.trim() === label)!, (n) => n.nodeName === 'INPUT')!;
  const messages = () => (m.box.all() as Node_[]).filter((n) => (n.attributes.role === 'alert' || n.attributes.role === 'status') && !!find(n, (b) => b.attributes['aria-label'] === 'Dismiss'));
  const buttons = (label: string) => messages().flatMap((n) => all(n, 'BUTTON').filter((b) => b.textContent === label));
  return {
    state,
    answer,
    settleRest,
    messages,
    buttons,
    tick: async (label: string) => { await act(async () => { props(box(label)).onChange({ target: { checked: true } }); }); await settleRest(); },
    /** Presses `label` on the newest message that has it. */
    press: async (label: string) => { await press(buttons(label).at(-1)); await settleRest(); },
    visit: async (path: string) => {
      const settle = screenSettler(m.box, { quietMs: 40 });
      await act(async () => { await router.navigate(path); });
      await settle();
    },
    ticked: () => LABELS.filter((l) => props(box(l)).checked),
    saving: () => all(section(), 'P').some((p) => p.attributes.role === 'status' && p.textContent === 'Saving…'),
    /** Every change sent to the server, in order: the list of a save, or the address of an Undo. */
    sent: () => m.net.sent.filter((s) => s.method !== 'GET').map((s) => (s.method === 'PATCH' ? (s.body.approvals as string[]).join() : `undo ${s.path.split('/').at(-1)}`)),
  };
}
type M = Awaited<ReturnType<typeof loop>>;

/** The one message that says the Undo failed, with its reason, and nothing else that reports a failure. */
function couldNotUndo(m: M, reason: string) {
  const bad = m.messages().filter((n) => n.attributes.role === 'alert');
  assert.equal(bad.length, 1, 'one message');
  assert.ok(bad[0]!.textContent.startsWith(`Could not undo. ${reason}`), bad[0]!.textContent);
  return bad[0]!;
}

test('a tick made right after Undo waits for it and does not bring the undone box back', async (t) => {
  const m = await loop(t);
  await m.tick('Every change');
  await m.answer(0);
  await m.press('Undo');
  await m.tick('High-risk changes');
  assert.deepEqual(m.sent(), ['every_change', 'undo c0'], 'no save is sent while the Undo is on its way');
  await m.answer(1);
  assert.deepEqual(m.sent().slice(2), ['high_risk']);
  assert.ok(m.messages().some((n) => n.textContent.startsWith('Undone.')));
  await m.answer(2);
  assert.deepEqual(m.ticked(), ['High-risk changes']);
  assert.deepEqual(m.state.stored, ['high_risk']);
  assert.equal(m.saving(), false);
});

test('the undone box shows its earlier state at once, with "Saving…"', async (t) => {
  const m = await loop(t);
  await m.tick('Every change');
  await m.answer(0);
  await m.press('Undo');
  assert.deepEqual(m.ticked(), []);
  assert.equal(m.saving(), true);
  await m.answer(1);
  assert.deepEqual(m.ticked(), []);
  assert.equal(m.saving(), false);
});

test('Undo is sent after the saves made before it, and a refused one is told once', async (t) => {
  const m = await loop(t);
  await m.tick('Every change');
  await m.answer(0);
  await m.tick('High-risk changes');
  await m.press('Undo');
  assert.deepEqual(m.sent(), ['every_change', 'every_change,high_risk'], 'the Undo waits');
  await m.answer(1);
  assert.deepEqual(m.sent().slice(2), ['undo c0']);
  await m.answer(2);
  assert.deepEqual(m.ticked(), ['Every change', 'High-risk changes']);
  assert.deepEqual(m.state.stored, ['every_change', 'high_risk']);
  assert.equal(m.saving(), false);
  const said = couldNotUndo(m, PLAIN);
  assert.equal(m.buttons('Try again').length, 0, 'a refusal would only be refused again');
  await press(find(said, (b) => b.textContent === 'Show technical detail'));
  assert.equal(find(said, (b) => 'data-other' in b.attributes)?.textContent, `Could not undo. ${TECH}`);
});

test('a tick waiting behind a refused Undo keeps the box that was not undone', async (t) => {
  const m = await loop(t);
  await m.tick('Every change');
  await m.answer(0);
  await m.press('Undo');
  await m.tick('Changes in a sensitive area');
  await m.answer(1, 'refused');
  assert.deepEqual(m.sent().slice(2), ['every_change,sensitive_area']);
  await m.answer(2);
  assert.deepEqual(m.ticked(), ['Every change', 'Changes in a sensitive area']);
  assert.deepEqual(m.state.stored, ['every_change', 'sensitive_area']);
  couldNotUndo(m, PLAIN);
});

test('an Undo lost on the way offers "Try again", which takes its turn too', async (t) => {
  const m = await loop(t);
  await m.tick('Every change');
  await m.answer(0);
  await m.press('Undo');
  await m.answer(1, 'lost');
  couldNotUndo(m, OFFLINE);
  assert.deepEqual(m.ticked(), ['Every change']);
  await m.press('Try again');
  assert.deepEqual(m.ticked(), []);
  assert.equal(m.saving(), true);
  await m.tick('High-risk changes');
  assert.deepEqual(m.sent(), ['every_change', 'undo c0', 'undo c0'], 'the save waits for the second try');
  await m.answer(2);
  assert.deepEqual(m.sent().slice(3), ['high_risk']);
  await m.answer(3);
  assert.deepEqual(m.ticked(), ['High-risk changes']);
  assert.deepEqual(m.state.stored, ['high_risk']);
});

test('Undo pressed after leaving the page is sent, and the box is unticked on return', async (t) => {
  const m = await loop(t);
  await m.tick('Every change');
  await m.answer(0);
  await m.visit('/elsewhere');
  await m.press('Undo');
  assert.deepEqual(m.sent(), ['every_change', 'undo c0']);
  await m.answer(1);
  await m.visit('/loop/p1/checks');
  assert.deepEqual(m.ticked(), []);
  assert.deepEqual(m.state.stored, []);
  assert.equal(m.saving(), false);
});

// The message was made before the first of the two ticks had been read back: the Undo must not start from that old list.
for (const leaves of [false, true]) {
  test(`Undo of the second of two quick ticks keeps the first${leaves ? ', also when both were saved after leaving the page' : ''}`, async (t) => {
    const m = await loop(t);
    await m.tick('Every change');
    await m.tick('High-risk changes');
    if (leaves) await m.visit('/elsewhere');
    await m.answer(0);
    await m.answer(1);
    await m.press('Undo');
    if (leaves) await m.visit('/loop/p1/checks');
    assert.deepEqual(m.ticked(), ['Every change']);
    await m.tick('Changes in a sensitive area');
    await m.answer(2);
    assert.deepEqual(m.sent().slice(3), ['every_change,sensitive_area']);
    await m.answer(3);
    assert.deepEqual(m.ticked(), ['Every change', 'Changes in a sensitive area']);
    assert.deepEqual(m.state.stored, ['every_change', 'sensitive_area']);
  });
}
