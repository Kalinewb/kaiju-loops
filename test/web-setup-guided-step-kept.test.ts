// "Add a project": the step of the guided view stays when the setup view is switched, and "Finish" never leaves behind
// text that was not saved (UX: Zeigarnik effect, Postel's Law).
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { screenSettler } from './helpers/settle.ts';
import type { Choices } from '../shared/setup-schema.ts';
import { words } from '../shared/words.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { Wizard } = await import('../web/src/setup/Wizard.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

type View = 'guided' | 'all';
type Mode = 'simple' | 'advanced';
const FULL = { repo_url: 'https://github.com/someone/thing', name: 'Thing', machine_id: 'm1', stage: 'maintained' };
const ADDRESS = 'Where is the code?';
const NOTE = words('setting_not_saved').plain;
const REASON = 'That folder has no code in it.';
const OWN = 'That could not be saved. Check the connection and press Next.';
const FINISH = 'POST /api/projects/p2/finish';

/** How the server takes one save: it keeps it, refuses it with a reason, or is not reached. */
type Kind = 'ok' | 'refused' | 'lost';
type Answer = (change: Record<string, unknown>) => Kind | Promise<Kind>;

/** The real screen on one unfinished project, against a server that keeps what it accepts. */
async function page(t: TestContext, view: View, o: { answer?: Answer; mode?: Mode } = {}) {
  let answer: Answer = o.answer ?? (() => 'ok');
  const values: Record<string, unknown> = { ...FULL };
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  await act(async () => setMe(null));
  const m: Mounted = await mount(t, () => createElement(Later), { me: null });
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p2', name: values.name, setup_state: 'setting_up', values: { ...values } }], choices: { machines: [{ value: 'm1', label: 'This laptop' }] } }));
  m.net.on('PATCH /api/projects/p2', async (change) => {
    const kind = await answer(change);
    if (kind === 'lost') throw new TypeError('offline');
    if (kind === 'refused') return json(400, { error: REASON, tech: 'repo_url: not a git repository' });
    Object.assign(values, change);
    return { id: 'p2', values: { ...values } };
  });
  m.net.on(FINISH, () => ({ id: 'p2', setup_state: 'ready' }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: view }); show(true); });
  await m.settle();
  return Object.assign(m, {
    serve: (next: Answer) => { answer = next; },
    finishes: () => m.net.sent.filter((s) => `${s.method} ${s.path}` === FINISH).length,
    saves: () => m.net.sent.filter((s) => s.method === 'PATCH' && s.path === '/api/projects/p2').map((s) => s.body),
  });
}
type Page = Awaited<ReturnType<typeof page>>;

const nodes = (m: Mounted) => m.box.all() as Node_[];
function control(m: Mounted, label = ADDRESS): Node_ {
  const l = find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent === label && 'for' in n.attributes);
  const c = l && find(m.box, (n) => n.attributes.id === l.attributes.for);
  assert.ok(c, `no control named "${label}"`);
  return c;
}
const value = (m: Mounted, label = ADDRESS) => props(control(m, label)).value;
const note = (m: Mounted, label = ADDRESS) => {
  const id = control(m, label).attributes['aria-describedby'];
  return find(m.box, (n) => n.attributes.id === id)!.textContent as string;
};
const type = async (m: Mounted, text: string, label = ADDRESS) => { const c = control(m, label); await act(async () => props(c).onChange({ target: { value: text }, currentTarget: c })); };
const blur = async (m: Mounted, label = ADDRESS) => { const c = control(m, label); await act(async () => props(c).onBlur({ target: c })); };
const radio = (m: Mounted, v: string) => find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.type === 'radio' && props(n).value === v)!;
const alerts = (m: Mounted) => nodes(m).filter((n) => n.attributes.role === 'alert').map((n) => n.textContent as string);
const step = (m: Mounted) => Number(/Step (\d+) of 4/.exec(m.view())?.[1] ?? 0);
/** The heading of the guided step. */
const heading = (m: Mounted) => {
  const f = find(m.box, (n) => n.nodeName === 'FORM' && /Step \d/.test(n.textContent))!;
  return find(f, (n) => n.nodeName === 'H2')!;
};
const focused = () => (globalThis.document as unknown as { activeElement: unknown }).activeElement;
const to = async (m: Page, view: View, settle: () => Promise<unknown> = m.settle) => {
  await choose(radio(m, view));
  await settle();
  assert.equal(step(m) > 0, view === 'guided', `the ${view} view is not shown`);
};
/** Presses the filled button of the guided view: Next, or Finish on the last step. */
const next = async (m: Mounted) => { const f = find(m.box, (n) => n.nodeName === 'FORM' && /Step \d/.test(n.textContent))!; await act(async () => props(f).onSubmit({ preventDefault() {} })); await m.settle(); };
const goTo = async (m: Mounted, n: number) => { while (step(m) < n) await next(m); assert.equal(step(m), n); };

test('the step stays when the view is switched and switched back, and the keyboard is not moved', async (t) => {
  const m = await page(t, 'guided');
  await goTo(m, 3);
  await to(m, 'all');
  const before = focused();
  await to(m, 'guided');
  assert.equal(step(m), 3);
  assert.equal(value(m, 'Runs on'), 'm1');
  assert.equal(focused(), before);
  assert.notEqual(focused(), heading(m));
});

test('another project starts at step 1, also after a switch of the view', async (t) => {
  for (const switched of [false, true]) {
    const m = await page(t, 'guided');
    await goTo(m, 3);
    if (switched) { await to(m, 'all'); await to(m, 'guided'); }
    assert.equal(step(m), 3);
    await press(byText(m.box, 'button', 'Start another project'));
    await m.settle();
    assert.equal(step(m), 1);
    assert.equal(value(m), '');
  }
});

test('a choice refused on the all-settings page does not hold back Next on another step', async (t) => {
  const m = await page(t, 'all', { answer: (c) => ('stage' in c ? 'refused' : 'ok') });
  await choose(radio(m, 'prototype'));
  await m.settle();
  assert.deepEqual(alerts(m).length, 1);
  // A later save that goes through clears the line at the top.
  await type(m, 'Better thing', 'Name');
  await blur(m, 'Name');
  await m.settle();
  await to(m, 'guided');
  assert.equal(step(m), 1);
  await next(m);
  assert.equal(step(m), 2);
  assert.deepEqual(alerts(m), []);
});

test('text refused on the all-settings page is marked in its step, and Next there sends it again', async (t) => {
  const m = await page(t, 'all', { answer: () => 'refused' });
  await type(m, '/srv/nothing');
  await blur(m);
  await m.settle();
  await to(m, 'guided');
  assert.equal(value(m), '/srv/nothing');
  assert.ok(note(m).startsWith(NOTE), note(m));
  m.serve(() => 'ok');
  await next(m);
  assert.deepEqual(m.saves(), [{ repo_url: '/srv/nothing' }, { repo_url: '/srv/nothing' }]);
  assert.equal(step(m), 2);
});

test('Finish goes back to an earlier step with text that was not saved, at every press, and finishes once it is saved', async (t) => {
  for (const kind of ['refused', 'lost'] as const) {
    const m = await page(t, 'guided');
    await goTo(m, 4);
    await to(m, 'all');
    m.serve(() => kind);
    await type(m, '/srv/nothing');
    await blur(m);
    await m.settle();
    await to(m, 'guided');
    assert.equal(step(m), 4);
    const shown = (press: string) => {
      assert.equal(m.finishes(), 0, press);
      assert.equal(step(m), 1, press);
      assert.equal(value(m), '/srv/nothing');
      assert.ok(note(m).startsWith(NOTE), note(m));
      assert.equal(alerts(m).length, 1, alerts(m).join('|'));
      assert.ok(alerts(m)[0]!.startsWith(kind === 'refused' ? REASON : OWN), alerts(m)[0]);
    };
    await next(m);
    shown('first press');
    assert.equal(focused(), heading(m));
    // The same button a second time: it is "Next" of step 1 now, which sends the text again and stays when that fails.
    await next(m);
    shown('second press');
    m.serve(() => 'ok');
    await next(m);
    assert.equal(step(m), 2);
    await goTo(m, 4);
    await next(m);
    assert.equal(m.finishes(), 1);
  }
});

test('Finish goes back to an earlier step with typed text that fails its check, and finishes once it is put right', async (t) => {
  for (const [label, bad, good, its] of [['Name', '', 'Better thing', 2], [ADDRESS, 'not an address', '/srv/thing', 1]] as const) {
    const m = await page(t, 'guided');
    await goTo(m, 4);
    await to(m, 'all');
    await type(m, bad, label);
    await blur(m, label);
    await m.settle();
    await to(m, 'guided');
    for (const nth of ['first press', 'second press']) {
      await next(m);
      assert.equal(m.finishes(), 0, nth);
      assert.equal(step(m), its, nth);
      assert.equal(value(m, label), bad);
      assert.equal(control(m, label).attributes['aria-invalid'], 'true');
      assert.ok(!alerts(m).some((a) => a.startsWith(OWN.slice(0, 24))), alerts(m).join('|'));
    }
    assert.deepEqual(m.saves(), []);
    await type(m, good, label);
    await goTo(m, 4);
    await next(m);
    assert.equal(m.finishes(), 1);
  }
});

test('an earlier step whose save fails while Finish waits is gone to, and nothing is finished', async (t) => {
  const waiting: ((k: Kind) => void)[] = [];
  const m = await page(t, 'guided');
  const settle = screenSettler(m.box, { quietMs: 40, held: () => waiting.length });
  await goTo(m, 4);
  await to(m, 'all');
  m.serve(() => new Promise<Kind>((give) => waiting.push(give)));
  await type(m, '/srv/slow');
  await blur(m);
  await to(m, 'guided', settle);
  const f = find(m.box, (n) => n.nodeName === 'FORM' && /Step \d/.test(n.textContent))!;
  await act(async () => props(f).onSubmit({ preventDefault() {} }));
  await act(async () => waiting.shift()!('refused'));
  await settle();
  assert.equal(m.finishes(), 0);
  assert.equal(step(m), 1);
  assert.equal(focused(), heading(m));
  assert.ok(note(m).startsWith(NOTE), note(m));
});

test('a save that fails while the guided view is open still keeps Next where it is and says why', async (t) => {
  const m = await page(t, 'guided', { answer: () => 'refused' });
  await to(m, 'all');
  await to(m, 'guided');
  await type(m, '/srv/nothing');
  await blur(m);
  await m.settle();
  await next(m);
  assert.equal(step(m), 1);
  assert.equal(alerts(m).length, 1);
  assert.ok(alerts(m)[0]!.startsWith(REASON), alerts(m)[0]);
});

test('the line about a save without a reason is plain in Simple and technical in Advanced', async (t) => {
  const tech = words('setup_not_saved', { button: 'Next' }).tech;
  assert.equal(words('setup_not_saved', { button: 'Next' }).plain, OWN);
  assert.equal(words('setup_not_saved', { again: true, button: 'Finish' }).plain, 'That could not be saved. Check the connection, make the change again and press Finish.');
  assert.match(tech, /no answer or was refused without a reason/);
  for (const [mode, said] of [['simple', OWN], ['advanced', tech]] as const) {
    const m = await page(t, 'guided', { mode, answer: () => 'lost' });
    await type(m, '/srv/thing');
    await next(m);
    assert.deepEqual(alerts(m), [said]);
  }
});

test('a wizard without a store moves, goes back and finishes as before', async (t) => {
  let done = 0;
  const choices: Choices = { machines: [{ value: 'm1', label: 'This laptop' }], providers: [], presets: [] };
  await act(async () => setMe(null));
  const m = await mount(t, () => createElement(Wizard, { kind: 'project', values: FULL, choices, onChange: () => true, onDone: () => { done++; } }), { me: null });
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }));
  assert.equal(step(m), 1);
  await goTo(m, 4);
  await press(byText(m.box, 'button', 'Back'));
  assert.equal(step(m), 3);
  assert.equal(focused(), heading(m));
  await goTo(m, 4);
  await next(m);
  assert.equal(done, 1);
});
