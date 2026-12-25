// The guided steps on the Loop page: a setting the server refused gives the server's reason beside Next. The line about
// the connection is only for a server that was not reached.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, find, json, mount, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { words } from '../shared/words.ts';

const { LoopSettingsScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const URL = '/api/loops/p1/settings';
const ANSWER = {
  values: { preset_id: 'small', goal: 'steady', finish_by: null, week_share: 50, engineers_max: 2, max_attempts: 3, batch_merges: 5, batch_age_s: 21600 },
  choices: { presets: [{ value: 'small', label: 'Small team' }] },
};
const REASON = { plain: 'That goal cannot be used while the loop is stopping.', tech: 'goal: refused while state=stopping' };
const BAD_ANSWER = 'VibMngr did not answer properly. Wait a moment, then try again.';
const CONNECTION = words('setup_not_saved', { again: true, button: 'Next' });

type Mode = 'simple' | 'advanced';
const SHOWN = [['simple', 'plain', 'tech'], ['advanced', 'tech', 'plain']] as const;

async function loop(t: TestContext, mode: Mode, setup: 'guided' | 'all', reply: () => object) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/loop/:project/settings', element: createElement(Fragment, null, createElement(LoopSettingsScreen), createElement(ToastHost)) }], { initialEntries: ['/loop/p1/settings'] });
  await act(async () => setMe(null));
  const m = await mount(t, () => createElement(Later), { me: null });
  m.net.on(`GET ${URL}`, () => ANSWER);
  m.net.on(`PATCH ${URL}`, reply);
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: [], choices: { providers: [] } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup }); show(true); });
  await m.settle();
  return m;
}

const radio = (m: Mounted, value: string) => find(m.box, (n) => n.nodeName === 'INPUT' && props(n).type === 'radio' && props(n).value === value)!;
const form = (m: Mounted) => find(m.box, (n) => n.nodeName === 'FORM')!;
const next = async (m: Mounted) => { const f = form(m); await act(async () => props(f).onSubmit({ preventDefault() {} })); await m.settle(); };
const alerts = (m: Mounted) => (form(m).all() as Node_[]).filter((n) => n.attributes.role === 'alert').map((n) => n.textContent);
const pick = async (m: Mounted, value: string) => { await choose(radio(m, value)); await m.settle(); };
const onStep = (m: Mounted, n: number) => assert.match(m.view(), new RegExp(`Step ${n} of 3`));
const times = (text: string, part: string) => text.split(part).length - 1;

/** The guided steps, on "The goal". */
async function onGoal(t: TestContext, mode: Mode, reply: () => object) {
  const m = await loop(t, mode, 'guided', reply);
  await next(m);
  onStep(m, 2);
  return m;
}
const refuse = () => json(400, { error: REASON.plain, tech: REASON.tech });

for (const [mode, says, other] of SHOWN) {
  test(`${mode}: a refused goal is told at once with no Undo, then beside Next with the server's reason`, async (t) => {
    const m = await onGoal(t, mode, refuse);
    await pick(m, 'fast');
    assert.equal(times(m.view(), REASON[says]), 1, 'told before Next is pressed');
    assert.equal(byText(m.box, 'button', 'Undo'), undefined);
    await next(m);
    onStep(m, 2);
    assert.equal(alerts(m).length, 1);
    assert.ok(alerts(m)[0]!.startsWith(REASON[says]), alerts(m)[0]);
    assert.ok(!alerts(m)[0]!.includes(REASON[other]));
    assert.doesNotMatch(m.view(), /Check the connection/);
    assert.equal(props(radio(m, 'steady')).checked, true);
  });
}

test('a server that cannot be reached gets the line about the connection beside Next', async (t) => {
  const m = await onGoal(t, 'simple', () => { throw new TypeError('offline'); });
  await pick(m, 'fast');
  await next(m);
  onStep(m, 2);
  assert.deepEqual(alerts(m), [CONNECTION.plain]);
});

test('an answer that cannot be used is named beside Next, not the connection', async (t) => {
  const m = await onGoal(t, 'simple', () => new Response('<html>sign in</html>', { status: 200 }));
  await pick(m, 'fast');
  await next(m);
  onStep(m, 2);
  assert.equal(alerts(m).length, 1);
  assert.ok(alerts(m)[0]!.startsWith(BAD_ANSWER), alerts(m)[0]);
  assert.doesNotMatch(m.view(), /Check the connection/);
});

test('after a refusal, an accepted choice takes the reason away and Next goes on', async (t) => {
  let answer: () => object = refuse;
  const m = await onGoal(t, 'simple', () => answer());
  await pick(m, 'fast');
  await next(m);
  assert.equal(alerts(m).length, 1);
  answer = () => ({ ...ANSWER, values: { ...ANSWER.values, goal: 'fast' } });
  await pick(m, 'fast');
  assert.deepEqual(alerts(m), []);
  await next(m);
  onStep(m, 3);
});

test('with all settings, a refused change is told once and the stored goal stays chosen', async (t) => {
  const m = await loop(t, 'simple', 'all', refuse);
  await pick(m, 'fast');
  assert.equal(times(m.view(), REASON.plain), 1);
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
  assert.equal(props(radio(m, 'fast')).checked, false);
  assert.equal(props(radio(m, 'steady')).checked, true);
});
