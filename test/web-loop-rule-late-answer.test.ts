// The answer to "Add this rule" can come after the person has gone to another page: a refusal is then said at once and
// shown by the form they come back to. Opening "More choices" meanwhile is no change, so a made rule cannot be sent twice.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press, props, store } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { screenSettler } from './helpers/settle.ts';

const { AppRoutes } = await import('../web/src/app/router.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { SEND_LIMIT_MS } = await import('../web/src/lib/api.ts');
const { RULE_START, forgetRule, keepRule, refusedRule, sendRule } = await import('../web/src/screens/loop/kept-rule.ts');

const KEY = 'vibmngr-draft-rule-p1';
const PEOPLE = [{ id: 'p-eng', name: 'Engineer' }, { id: 'p-rev', name: 'Reviewer' }];
const made = { changeId: null, note: { code: 'x', tech: 'x', plain: 'Rule added.' } };
const REFUSAL = { error: 'That person does not work on this project.', tech: 'person p-eng is not on project p1' };
const LEAD = 'The rule was not added. ';

async function app(t: TestContext, opts: { mode?: 'simple' | 'advanced'; saved?: Record<string, string>; people?: () => Response | object } = {}) {
  // What is remembered in memory outlives a test's page.
  forgetRule('p1'); forgetRule('p2');
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '*', element: createElement(Fragment, null, createElement(AppRoutes), createElement(ToastHost)) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Later), { saved: opts.saved });
  for (const id of ['p1', 'p2']) {
    const at = `/api/projects/${id}`;
    m.net.on(`GET ${at}/rules`, () => ({ rules: [] }));
    m.net.on(`GET ${at}/people`, opts.people ?? (() => ({ people: PEOPLE, choices: { providers: [] } })));
    m.net.on(`GET ${at}/areas`, () => ({ areas: [] }));
    m.net.on(`GET ${at}/approvals`, () => ({ approvals: [] }));
    m.net.on(`GET ${at}/checks`, () => ({ static: [], full: [], timeout_s: 600 }));
  }
  m.net.on('GET /api/projects', () => ({ projects: ['p1', 'p2'].map((id) => ({ id, setup_state: 'ready', values: { name: id, stage: 'development' } })), choices: { machines: [] } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: opts.mode ?? 'simple', setup: 'guided' }); show(true); });
  // A settler made at each move does not wait for a save that a test is holding back.
  const go = async (to: string) => {
    const settle = screenSettler(m.box, { quietMs: 40 });
    await act(async () => { await router.navigate(to); });
    await settle();
  };
  await go('/loop/p1/team');
  // Goes away without waiting, for when the clock is held.
  const leave = () => act(async () => { await router.navigate('/loop/p1/checks'); });
  return { ...m, go, leave, team: () => go('/loop/p1/team'), away: () => go('/loop/p1/checks') };
}
type M = Awaited<ReturnType<typeof app>>;
const form = (m: M) => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === 'Add a rule')!;
const labelled = (f: Node_, label: string) => {
  const l = find(f, (n) => n.nodeName === 'LABEL' && n.textContent.trim() === label)!;
  return find(f, (n) => n.attributes.id !== undefined && n.attributes.id === l.attributes.for)!;
};
const value = (m: M, label: string) => props(labelled(form(m), label)).value;
const set = (m: M, label: string, to: string) => act(async () => { props(labelled(form(m), label)).onChange({ target: { value: to }, currentTarget: { value: to } }); });
const push = (m: M, label: string) => press(byText(form(m), 'button', label));
const send = (m: M) => push(m, 'Add this rule');
const posts = (m: M) => m.net.sent.filter((s) => s.method === 'POST' && s.path.endsWith('/rules'));
const alerts = (m: M) => (m.box.all() as Node_[]).filter((n) => n.attributes.role === 'alert');
const button = (m: M) => props(byText(form(m), 'button', 'Add this rule')!);
/** The one alert of the page is the form's, with these words. */
function inForm(m: M, words: string) {
  assert.equal(alerts(m).length, 1);
  assert.ok(form(m).contains(alerts(m)[0]));
  assert.ok(alerts(m)[0].textContent.startsWith(words), alerts(m)[0].textContent);
}
/** A new rule with words and a person, ready to save. */
async function fill(m: M) {
  await press(byText(m.box, 'button', 'Add a rule'));
  await set(m, 'When', 'words');
  await set(m, 'Words', 'login');
  await set(m, 'Give it to', 'p-eng');
}
/** The save waits until the test answers it. */
function held(m: M) {
  let answer: (r: Response) => void = () => {};
  m.net.on('POST /api/projects/p1/rules', () => new Promise<Response>((done) => { answer = done; }) as unknown as Response);
  return async (status: number, body: unknown) => {
    await act(async () => { answer(json(status, body)); });
    // The lists are read again a moment after a change.
    await act(() => new Promise<void>((done) => setTimeout(done, 120)));
    await m.settle();
  };
}
/** Sends the filled rule, leaves, and has it refused there. */
async function refusedAway(m: M) {
  const answer = held(m);
  await fill(m);
  await send(m);
  await m.away();
  await answer(400, REFUSAL);
}
const kept = (m: M) => ['When', 'Words', 'Give it to', 'On'].map((l) => value(m, l));
const dismiss = (m: M) => press(find(m.box, (n) => n.attributes['aria-label'] === 'Dismiss'));

for (const [mode, words] of [['simple', REFUSAL.error], ['advanced', REFUSAL.tech]] as const) {
  test(`a refusal that comes on another page is said there once, and the returned form shows it (${mode})`, async (t) => {
    const m = await app(t, { mode });
    await refusedAway(m);
    assert.equal(alerts(m).length, 1);
    assert.ok(alerts(m)[0].textContent.startsWith(LEAD + words), alerts(m)[0].textContent);
    await dismiss(m);
    await m.team();
    assert.deepEqual(kept(m), ['words', 'login', 'p-eng', 'standard']);
    inForm(m, words);
    assert.equal(button(m).disabled, false);
    // It stays on a later visit, and is not said a second time.
    await m.away();
    assert.equal(alerts(m).length, 0);
    await m.team();
    inForm(m, words);
  });
}

test('the same when no answer came in time', async (t) => {
  const m = await app(t);
  held(m);
  await fill(m);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await send(m);
  await m.leave();
  await act(async () => { t.mock.timers.tick(SEND_LIMIT_MS); });
  t.mock.timers.reset();
  // The held request never ends, so only a settler made now does not wait for it.
  await screenSettler(m.box, { quietMs: 40 })();
  const why = 'VibMngr did not answer in time.';
  assert.equal(alerts(m).length, 1);
  assert.ok(alerts(m)[0].textContent.startsWith(LEAD + why), alerts(m)[0].textContent);
  await dismiss(m);
  await m.team();
  assert.deepEqual(kept(m), ['words', 'login', 'p-eng', 'standard']);
  inForm(m, why);
  assert.equal(button(m).disabled, false);
});

test('a refusal while the form is open is shown in it, with no message beside it', async (t) => {
  await t.test('on the form that sent it', async (t) => {
    const m = await app(t);
    const answer = held(m);
    await fill(m);
    await send(m);
    await answer(400, REFUSAL);
    inForm(m, REFUSAL.error);
  });
  await t.test('on a form opened again before the answer', async (t) => {
    const m = await app(t);
    const answer = held(m);
    await fill(m);
    await send(m);
    await m.away();
    await m.team();
    await answer(400, REFUSAL);
    inForm(m, REFUSAL.error);
    assert.equal(button(m).disabled, false);
  });
});

test('the reason goes with a changed choice, with Close and with a good second save, and stays in its project', async (t) => {
  await t.test('a changed choice', async (t) => {
    const m = await app(t);
    await refusedAway(m);
    await dismiss(m);
    await m.team();
    await push(m, 'More choices');
    inForm(m, REFUSAL.error);
    await set(m, 'Words', 'token');
    assert.equal(alerts(m).length, 0);
    await m.away();
    await m.team();
    assert.equal(alerts(m).length, 0);
  });
  await t.test('Close', async (t) => {
    const m = await app(t);
    await refusedAway(m);
    await dismiss(m);
    await m.team();
    await push(m, 'Close');
    await press(byText(m.box, 'button', 'Add a rule'));
    assert.equal(alerts(m).length, 0);
  });
  await t.test('a good second save', async (t) => {
    const m = await app(t);
    await refusedAway(m);
    await dismiss(m);
    await m.team();
    const answer = held(m);
    await send(m);
    assert.equal(alerts(m).length, 0, 'the next press takes it away');
    await answer(200, made);
    assert.equal(form(m), undefined);
    await press(byText(m.box, 'button', 'Add a rule'));
    assert.equal(alerts(m).length, 0);
  });
  await t.test('another project', async (t) => {
    const m = await app(t);
    await refusedAway(m);
    await dismiss(m);
    await m.go('/loop/p2/team');
    await press(byText(m.box, 'button', 'Add a rule'));
    assert.equal(alerts(m).length, 0);
  });
});

test('only "More choices" opened while the save is on its way: the form closes, nothing is kept, one rule was sent', async (t) => {
  for (const where of ['on the form', 'before leaving']) {
    await t.test(where, async (t) => {
      const m = await app(t);
      const answer = held(m);
      await fill(m);
      await send(m);
      await push(m, 'More choices');
      if (where === 'before leaving') await m.away();
      await answer(200, made);
      if (where === 'before leaving') await m.team();
      assert.equal(form(m), undefined);
      assert.equal(store.has(KEY), false);
      assert.equal(posts(m).length, 1);
    });
  }
});

// The form has no button that closes "More choices" again, so this is asked of the kept rule itself.
test('only "More choices" closed while the save is on its way: nothing is kept', async (t) => {
  await app(t);
  const sent = { ...RULE_START, person: 'p-eng', more: true };
  keepRule('p1', sent);
  assert.equal(await sendRule('p1', sent, async () => { keepRule('p1', { ...sent, more: false }); return null; }), null);
  assert.equal(store.has(KEY), false);
  assert.equal(refusedRule('p1'), null);
});

test('a second person chosen meanwhile: the form stays with the newer choices', async (t) => {
  const m = await app(t);
  const answer = held(m);
  await fill(m);
  await send(m);
  await push(m, 'More choices');
  await set(m, 'Then', 'p-rev');
  await answer(200, made);
  assert.equal(value(m, 'Then'), 'p-rev');
  assert.ok(store.get(KEY)!.includes('p-rev'));
});

test('Close on the form that cannot read the people forgets the kept rule', async (t) => {
  const rule = JSON.stringify({ ...RULE_START, when: 'words', words: 'login', person: 'p-eng' });
  const m = await app(t, { saved: { [KEY]: rule }, people: () => json(500, { error: 'Could not read the people.' }) });
  await press(byText(find(m.box, (n) => n.attributes['aria-label'] === 'Add a rule')!, 'button', 'Close'));
  assert.equal(store.has(KEY), false);
  await m.away();
  await m.team();
  assert.equal(find(m.box, (n) => n.attributes['aria-label'] === 'Add a rule'), undefined);
  assert.equal(store.has(KEY), false);
});
