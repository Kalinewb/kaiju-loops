// A new rule that is not saved yet is kept per project: it is there again after a visit to another page (the form's own
// link leads to one) or after loading the page again, until "Close" or a save the server made.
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

const KEY = 'vibmngr-draft-rule-p1';
const RULE = { id: 'r1', sort: 1, match: { words: ['docs'] }, personId: 'p-eng', tier: 'strong', thenPersonId: null,
  labelPlain: 'Words in the title: docs → Engineer on stronger', labelTech: 'words:docs → Engineer (strong)' };
const PEOPLE = [{ id: 'p-eng', name: 'Engineer' }, { id: 'p-rev', name: 'Reviewer' }];
const made = { changeId: null, note: { code: 'x', tech: 'x', plain: 'Rule added.' } };

async function app(t: TestContext, saved: Record<string, string> = {}) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '*', element: createElement(Fragment, null, createElement(AppRoutes), createElement(ToastHost)) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Later), { saved });
  const areas: { id: string; name: string; globs: string[] }[] = [];
  for (const id of ['p1', 'p2']) {
    const at = `/api/projects/${id}`;
    m.net.on(`GET ${at}/rules`, () => ({ rules: [RULE] }));
    m.net.on(`GET ${at}/people`, () => ({ people: PEOPLE, choices: { providers: [] } }));
    m.net.on(`GET ${at}/areas`, () => ({ areas: [...areas] }));
    m.net.on(`GET ${at}/approvals`, () => ({ approvals: [] }));
    m.net.on(`GET ${at}/checks`, () => ({ static: [], full: [], timeout_s: 600 }));
  }
  m.net.on('GET /api/projects', () => ({ projects: ['p1', 'p2'].map((id) => ({ id, setup_state: 'ready', values: { name: id, stage: 'development' } })), choices: { machines: [] } }));
  m.net.on('POST /api/projects/p1/areas', (body) => { areas.push({ id: 'a1', ...body }); return made; });
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }); show(true); });
  // A settler made at each move does not wait for a save that a test is holding back.
  const go = async (to: string) => {
    const settle = screenSettler(m.box, { quietMs: 40 });
    await act(async () => { await router.navigate(to); });
    await settle();
  };
  await go('/loop/p1/team');
  return { ...m, go, team: () => go('/loop/p1/team'), away: () => go('/loop/p1/checks') };
}
type M = Awaited<ReturnType<typeof app>>;
const form = (m: M, name = 'Add a rule') => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === name)!;
const labelled = (f: Node_, label: string) => {
  const l = find(f, (n) => n.nodeName === 'LABEL' && n.textContent.trim() === label)!;
  return find(f, (n) => n.attributes.id !== undefined && n.attributes.id === l.attributes.for)!;
};
const value = (m: M, label: string) => props(labelled(form(m), label)).value;
const set = (m: M, label: string, to: string, f = form(m)) => act(async () => { props(labelled(f, label)).onChange({ target: { value: to }, currentTarget: { value: to } }); });
const open = (m: M) => press(byText(m.box, 'button', 'Add a rule'));
const push = (m: M, label: string) => press(byText(form(m), 'button', label));
const posts = (m: M) => m.net.sent.filter((s) => s.method === 'POST' && s.path.endsWith('/rules'));
/** A new rule with words and a person, ready to save. */
async function fill(m: M, words = 'login') {
  await open(m);
  await set(m, 'When', 'words');
  await set(m, 'Words', words);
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
/** Presses save while the answer is held, when the screen cannot settle. */
const send = (m: M) => push(m, 'Add this rule');

test('adding the first area from the form\u2019s own link keeps every choice, and saving sends that rule once', async (t) => {
  const m = await app(t);
  m.net.on('POST /api/projects/p1/rules', () => made);
  await open(m);
  await set(m, 'When', 'area');
  await set(m, 'Give it to', 'p-eng');
  await set(m, 'On', 'strong');
  await push(m, 'More choices');
  await set(m, 'Then', 'p-rev');
  await press(byText(form(m), 'a', 'Open Checks and approvals'));
  await m.away();
  assert.equal(form(m), undefined);
  await press(byText(m.box, 'button', 'Add an area'));
  const area = form(m, 'Add an area');
  await set(m, 'Name', 'payments', area);
  await act(async () => { const n = find(area, (x) => x.nodeName === 'TEXTAREA')!; props(n).onChange({ target: { value: 'pay/**' }, currentTarget: { value: 'pay/**' } }); });
  await press(find(area, (n) => n.nodeName === 'BUTTON' && props(n).type === 'submit'));
  await m.settle();
  await m.team();
  assert.deepEqual(['When', 'Which area', 'Give it to', 'On', 'Then'].map((l) => value(m, l)), ['area', 'payments', 'p-eng', 'strong', 'p-rev']);
  await send(m);
  await m.settle();
  assert.equal(posts(m).length, 1);
  const { match, personId, tier, thenPersonId } = posts(m)[0].body;
  assert.deepEqual({ match, personId, tier, thenPersonId }, { match: { area: 'payments' }, personId: 'p-eng', tier: 'strong', thenPersonId: 'p-rev' });
});

test('typed words are back after another screen and after the page is drawn afresh', async (t) => {
  await t.test('another screen', async (t) => {
    const m = await app(t);
    await fill(m, 'login, token');
    await m.go('/now');
    await m.team();
    assert.equal(value(m, 'Words'), 'login, token');
  });
  const kept = store.get(KEY)!;
  await t.test('drawn afresh from the storage', async (t) => {
    const m = await app(t, { [KEY]: kept });
    assert.equal(value(m, 'When'), 'words');
    assert.equal(value(m, 'Words'), 'login, token');
    assert.equal(value(m, 'Give it to'), 'p-eng');
  });
});

test('each project has its own unfinished rule', async (t) => {
  const m = await app(t);
  await fill(m);
  await m.go('/loop/p2/team');
  assert.equal(form(m), undefined);
  await m.team();
  assert.equal(value(m, 'Words'), 'login');
});

test('after Close, and after a save, coming back shows no form and nothing is kept', async (t) => {
  const m = await app(t);
  m.net.on('POST /api/projects/p1/rules', () => made);
  for (const end of ['Close', 'Add this rule']) {
    await fill(m);
    assert.ok(store.has(KEY));
    await push(m, end);
    await m.settle();
    assert.equal(form(m), undefined, end);
    await m.away();
    await m.team();
    assert.equal(form(m), undefined, end);
    assert.equal(store.has(KEY), false, end);
  }
});

test('a save answered after leaving removes the kept rule', async (t) => {
  const m = await app(t);
  const answer = held(m);
  await fill(m);
  await send(m);
  await m.away();
  await answer(200, made);
  assert.equal(store.has(KEY), false);
  await m.team();
  assert.equal(form(m), undefined);
});

test('a form opened again before the answer cannot send twice and closes when the rule is made', async (t) => {
  const m = await app(t);
  const answer = held(m);
  await fill(m);
  await send(m);
  await m.away();
  await m.team();
  assert.equal(props(byText(form(m), 'button', 'Add this rule')!).disabled, true);
  await answer(200, made);
  assert.equal(form(m), undefined);
  assert.equal(store.has(KEY), false);
  assert.equal(posts(m).length, 1);
});

test('words typed while a save is on its way stay', async (t) => {
  await t.test('on the same form', async (t) => {
    const m = await app(t);
    const answer = held(m);
    await fill(m);
    await send(m);
    await set(m, 'Words', 'newer');
    await answer(200, made);
    assert.equal(value(m, 'Words'), 'newer');
    assert.ok(store.get(KEY)!.includes('newer'));
  });
  await t.test('before leaving', async (t) => {
    const m = await app(t);
    const answer = held(m);
    await fill(m);
    await send(m);
    await set(m, 'Words', 'newer');
    await m.away();
    await answer(200, made);
    await m.team();
    assert.equal(value(m, 'Words'), 'newer');
  });
});

test('a refused save keeps the rule', async (t) => {
  const m = await app(t);
  const answer = held(m);
  await fill(m);
  await send(m);
  await m.away();
  await answer(400, { error: 'That person does not work on this project.' });
  await m.team();
  assert.equal(value(m, 'Words'), 'login');
  assert.equal(props(byText(form(m), 'button', 'Add this rule')!).disabled, false);
});

test('opening and leaving the form without a change keeps nothing', async (t) => {
  const m = await app(t);
  await open(m);
  await m.away();
  assert.equal(store.has(KEY), false);
  await m.team();
  assert.equal(form(m), undefined);
  await open(m);
  await set(m, 'When', 'words');
  await set(m, 'When', 'all');
  assert.equal(store.has(KEY), false, 'back at the empty start');
});

test('broken storage content leaves a working empty form', async (t) => {
  const whole = { when: 'words', area: '', failed: '2', words: 'x', person: '', tier: 'standard', then: '', more: false };
  for (const stored of ['{', 'null', '[1]', '"words"', JSON.stringify({ ...whole, when: 'kept' }), JSON.stringify({ ...whole, words: 3 }), JSON.stringify({ ...whole, tier: 'huge' }), JSON.stringify({ when: 'words' })]) {
    await t.test(stored, async (t) => {
      const m = await app(t, { [KEY]: stored });
      assert.equal(form(m), undefined);
      await open(m);
      assert.equal(value(m, 'When'), 'all');
      assert.equal(value(m, 'Give it to'), '');
    });
  }
});

test('a storage that throws leaves a working form and no older copy', async (t) => {
  const real = globalThis.localStorage;
  t.after(() => { Object.assign(globalThis, { localStorage: real }); });
  const blocked = () => { throw new Error('blocked'); };
  await t.test('blocked', async (t) => {
    const m = await app(t);
    m.net.on('POST /api/projects/p1/rules', () => made);
    Object.assign(globalThis, { localStorage: { getItem: blocked, setItem: blocked, removeItem: blocked } });
    await fill(m);
    assert.equal(value(m, 'Words'), 'login');
    await send(m);
    await m.settle();
    assert.equal(posts(m).length, 1);
    assert.equal(form(m), undefined);
  });
  await t.test('full', async (t) => {
    Object.assign(globalThis, { localStorage: real });
    const m = await app(t);
    await fill(m);
    Object.assign(globalThis, { localStorage: { getItem: real.getItem, setItem: blocked, removeItem: real.removeItem } });
    await set(m, 'Words', 'newer');
    assert.equal(value(m, 'Words'), 'newer');
    assert.equal(store.has(KEY), false);
  });
});

test('a rule that was being edited is not opened again', async (t) => {
  const m = await app(t);
  await press(find(m.box, (n) => n.attributes['aria-label'] === `Edit: ${RULE.labelPlain}`));
  await set(m, 'Words', 'changed', form(m, 'Edit a rule'));
  await m.away();
  await m.team();
  assert.equal(form(m, 'Edit a rule'), undefined);
  assert.equal(form(m), undefined);
  assert.equal(store.has(KEY), false);
});
