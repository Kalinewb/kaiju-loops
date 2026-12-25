// The Settings and Team pages, drawn together: switching the setup view keeps the guided step, for the loop's settings
// and for "Add a person", and what was typed there is not lost (UX: Zeigarnik effect, Postel's Law).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { screenSettler } from './helpers/settle.ts';
import { words } from '../shared/words.ts';

const { LoopSettingsScreen, LoopTeamScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const SETTINGS = { preset_id: 'small', goal: 'steady', finish_by: null, week_share: 50, engineers_max: 2, max_attempts: 3, batch_merges: 5, batch_age_s: 21600 };
const PEOPLE_URL = '/api/projects/p1/people';
const NOTE = words('setting_not_saved').plain;
const ENGINEERS = 'Engineers at most';

async function page(t: TestContext) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/loop/:project/settings', element: createElement(Fragment, null, createElement(LoopSettingsScreen), createElement(LoopTeamScreen), createElement(ToastHost)) }], { initialEntries: ['/loop/p1/settings'] });
  await act(async () => setMe(null));
  const m = await mount(t, () => createElement(Later), { me: null });
  let lost = false;
  m.net.on('GET /api/projects', () => ({ projects: ['p1', 'p2'].map((id) => ({ id, setup_state: 'ready', values: {} })), choices: { machines: [] } }));
  for (const id of ['p1', 'p2']) {
    const at = `/api/projects/${id}`;
    const values: Record<string, unknown> = { ...SETTINGS };
    const answer = () => ({ values: { ...values }, choices: { presets: [{ value: 'small', label: 'Small team' }] } });
    m.net.on(`GET /api/loops/${id}/settings`, answer);
    m.net.on(`PATCH /api/loops/${id}/settings`, (change) => {
      if (lost) throw new TypeError('offline');
      Object.assign(values, change);
      return answer();
    });
    m.net.on(`GET ${at}/areas`, () => ({ areas: [] }));
    m.net.on(`GET ${at}/rules`, () => ({ rules: [] }));
    m.net.on(`GET ${at}/people`, () => ({ people: [], choices: { providers: [] } }));
  }
  m.net.on(`POST ${PEOPLE_URL}`, () => new Response(JSON.stringify({ id: 'n1', name: 'Night watch' }), { status: 201, headers: { 'x-change-id': 'cA' } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }); show(true); });
  await m.settle();
  return Object.assign(m, {
    lose: (on: boolean) => { lost = on; },
    go: async (id: string) => {
      const settle = screenSettler(m.box, { quietMs: 40 });
      await act(async () => { await router.navigate(`/loop/${id}/settings`); });
      await settle();
    },
    saves: () => m.net.sent.filter((s) => s.method === 'PATCH' && /\/api\/loops\//.test(s.path)).map((s) => s.body),
    posts: () => m.net.sent.filter((s) => s.method === 'POST' && s.path === PEOPLE_URL),
  });
}
type M = Awaited<ReturnType<typeof page>>;

/** The add form, or the form of the loop's settings, which comes first on the page. */
const person = (m: M) => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === 'Add a person')!;
const settings = (m: M) => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] !== 'Add a person' && /Step \d of 3|Each change is saved/.test(n.textContent))!;
const step = (f: Node_) => /Step (\d) of \d/.exec(f.textContent)?.[1];
const next = async (m: M, f: () => Node_) => { const at = f(); await act(async () => props(at).onSubmit({ preventDefault() {} })); await m.settle(); };
const goTo = async (m: M, f: () => Node_, n: string) => { while (step(f()) !== n) { const was = step(f()); await next(m, f); assert.notEqual(step(f()), was, `stuck at step ${was}`); } };
const control = (f: Node_, label: string) => {
  const l = find(f, (n) => n.nodeName === 'LABEL' && n.textContent === label)!;
  return find(f, (n) => n.attributes.id !== undefined && n.attributes.id === l.attributes.for)!;
};
const note = (f: Node_, label: string) => {
  const id = control(f, label).attributes['aria-describedby'];
  return find(f, (n) => n.attributes.id === id)!.textContent as string;
};
const type = async (m: M, f: () => Node_, label: string, value: string) => {
  await act(async () => { props(control(f(), label)).onChange({ target: { value }, currentTarget: { value } }); });
  await act(async () => { props(control(f(), label)).onBlur({}); });
  await m.settle();
};
const view = async (m: M, value: 'guided' | 'all') => {
  await choose(find(m.box, (n) => n.nodeName === 'INPUT' && props(n).type === 'radio' && props(n).value === value));
  await m.settle();
  assert.equal(step(settings(m)) !== undefined, value === 'guided', `the ${value} view is not shown`);
};
const focused = () => (globalThis.document as unknown as { activeElement: unknown }).activeElement;

test("(1) the loop's settings keep their step through All settings, and the keyboard is not moved", async (t) => {
  const m = await page(t);
  const at = () => settings(m);
  await goTo(m, at, '2');
  await view(m, 'all');
  const before = focused();
  await view(m, 'guided');
  assert.equal(step(at()), '2');
  assert.equal(focused(), before);
});

test('(2) a number refused in one view is still in its box and marked in the other', async (t) => {
  const m = await page(t);
  const at = () => settings(m);
  const marked = () => {
    assert.equal(props(control(at(), ENGINEERS)).value, '99');
    assert.equal(control(at(), ENGINEERS).attributes['aria-invalid'], 'true');
  };
  await goTo(m, at, '3');
  await type(m, at, ENGINEERS, '99');
  marked();
  await view(m, 'all');
  marked();
  await view(m, 'guided');
  assert.equal(step(at()), '3');
  marked();
  assert.deepEqual(m.saves(), []);
});

test('(3) text whose save failed stays, marked, through the switch, and Next on its step sends it again', async (t) => {
  const m = await page(t);
  const at = () => settings(m);
  const kept = () => {
    assert.equal(props(control(at(), ENGINEERS)).value, '4');
    assert.ok(note(at(), ENGINEERS).startsWith(NOTE), note(at(), ENGINEERS));
  };
  await goTo(m, at, '3');
  m.lose(true);
  await type(m, at, ENGINEERS, '4');
  kept();
  await view(m, 'all');
  kept();
  await view(m, 'guided');
  assert.equal(step(at()), '3');
  kept();
  m.lose(false);
  await next(m, at);
  assert.deepEqual(m.saves(), [{ engineers_max: 4 }, { engineers_max: 4 }]);
  assert.equal(props(control(at(), ENGINEERS)).value, '4');
  assert.ok(!note(at(), ENGINEERS).startsWith(NOTE), note(at(), ENGINEERS));
});

test('(4) another project starts at step 1, with none of that text', async (t) => {
  const m = await page(t);
  const at = () => settings(m);
  await goTo(m, at, '3');
  m.lose(true);
  await type(m, at, ENGINEERS, '4');
  await view(m, 'all');
  await view(m, 'guided');
  await m.go('p2');
  assert.equal(step(at()), '1');
  await view(m, 'all');
  assert.equal(props(control(at(), ENGINEERS)).value, '2');
  assert.ok(!note(at(), ENGINEERS).startsWith(NOTE), note(at(), ENGINEERS));
  assert.doesNotMatch(at().textContent, /could not be saved|not saved/i);
});

test('(5) "Add a person" keeps its step and values through All settings, and adds with one request', async (t) => {
  const m = await page(t);
  const at = () => person(m);
  await press(byText(m.box, 'button', 'Add a person'));
  await press(byText(at(), 'button', 'Security auditor'));
  await next(m, at);
  await type(m, at, 'Name', 'Night watch');
  await goTo(m, at, '3');
  const chosen = () => (at().all() as Node_[]).filter((n) => ['INPUT', 'SELECT', 'TEXTAREA'].includes(n.nodeName))
    .map((n) => [props(n).value, props(n).checked]);
  const before = chosen();
  assert.ok(before.length);
  await view(m, 'all');
  assert.equal(step(at()), undefined);
  await view(m, 'guided');
  assert.equal(step(at()), '3');
  assert.deepEqual(chosen(), before);
  await goTo(m, at, '4');
  await next(m, at);
  assert.equal(m.posts().length, 1);
  assert.equal(m.posts()[0].body.name, 'Night watch');
});

test('(6) after Close a new form starts at step 1, and Undo shows step 1 with the values and the keyboard on its heading', async (t) => {
  const m = await page(t);
  const at = () => person(m);
  const JOB = 'What should this person do?';
  const openOnStep3 = async () => {
    await press(byText(m.box, 'button', 'Add a person'));
    await press(byText(at(), 'button', 'Docs writer'));
    await type(m, at, JOB, 'Reads the notes');
    await goTo(m, at, '3');
  };
  await openOnStep3();
  await press(byText(m.box, 'button', 'Close'));
  await press(byText(m.box, 'button', 'Add a person'));
  assert.equal(step(at()), '1');
  await press(byText(m.box, 'button', 'Close'));

  await openOnStep3();
  await press(byText(m.box, 'button', 'Close'));
  await press(byText(m.box, 'button', 'Undo'));
  await m.settle();
  assert.equal(step(at()), '1');
  assert.equal(props(control(at(), JOB)).value, 'Reads the notes');
  assert.equal(focused(), find(at(), (n) => n.nodeName === 'H3'));
});
