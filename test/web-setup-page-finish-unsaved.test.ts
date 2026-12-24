// "Add a project", "All settings": Finish never leaves behind what was put in. It sends text that was not saved once
// more, waits for every save on its way, and finishes only when all of them went through.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { screenSettler } from './helpers/settle.ts';
import type { SettingsChange } from '../shared/setup-schema.ts';
import { words } from '../shared/words.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { Wizard } = await import('../web/src/setup/Wizard.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const FULL = { repo_url: 'https://github.com/someone/thing', name: 'Thing', machine_id: 'm1', stage: 'maintained' };
const REASON = 'A name like that is already in use.';
const NOTE = words('setting_not_saved').plain;
const ADDRESS = 'Where is the code?';
const PATCH = 'PATCH /api/projects/p2';
const FINISH = 'POST /api/projects/p2/finish';

async function draw(t: TestContext, view: 'guided' | 'all', element: () => ReturnType<typeof createElement>, serve?: (m: Mounted) => void) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? element() : null; }
  await act(async () => setMe(null));
  const m = await mount(t, () => createElement(Later), { me: null });
  serve?.(m);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: view }); show(true); });
  await m.settle();
  return m;
}

type Answer = (change: SettingsChange) => Response | null | Promise<Response | null>;

/** The real screen on a draft whose server keeps what it accepts. `answer` gives a refusal, or null to accept. */
async function page(t: TestContext, answer: Answer = () => null) {
  const values: Record<string, unknown> = { ...FULL };
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }, { path: '/now', element: createElement('p', null, 'The Now page') }], { initialEntries: ['/setup'] });
  const m = await draw(t, 'all', () => createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)), (m) => {
    m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p2', name: values.name, setup_state: 'setting_up', values: { ...values } }], choices: { machines: [{ value: 'm1', label: 'This laptop' }] } }));
    m.net.on(PATCH, async (change) => {
      const refused = await answer(change);
      if (refused) return refused;
      Object.assign(values, change);
      return { id: 'p2', values: { ...values } };
    });
    m.net.on(FINISH, () => ({ id: 'p2', setup_state: 'ready' }));
    m.net.on('POST /api/loops/p2/start', () => new Response('{}', { status: 200, headers: { 'x-change-id': 'c3' } }));
  });
  /** What was written, in order. */
  const writes = () => m.net.sent.filter((s) => s.method !== 'GET' && s.path.startsWith('/api/projects')).map((s) => `${s.method} ${s.path}${s.method === 'PATCH' ? ` ${JSON.stringify(s.body)}` : ''}`);
  return Object.assign(m, { writes });
}

const refusal = () => json(400, { error: REASON, tech: 'name: taken' });
const sentName = (name: string) => `${PATCH} ${JSON.stringify({ name })}`;

function control(m: Mounted, label = 'Name'): Node_ {
  const l = find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent === label && 'for' in n.attributes);
  const c = l && find(m.box, (n) => n.attributes.id === l.attributes.for);
  assert.ok(c, `no control named "${label}"`);
  return c;
}
const value = (m: Mounted, label = 'Name') => props(control(m, label)).value;
const note = (m: Mounted, label = 'Name') => {
  const id = control(m, label).attributes['aria-describedby'];
  return find(m.box, (n) => n.attributes.id === id)!.textContent as string;
};
const type = async (m: Mounted, text: string, label = 'Name') => { const c = control(m, label); await act(async () => props(c).onChange({ target: { value: text }, currentTarget: c })); };
const blur = async (m: Mounted, label = 'Name') => { const c = control(m, label); await act(async () => props(c).onBlur({ target: c })); };
const finishButton = (m: Mounted) => { const b = byText(m.box, 'button', 'Finish'); assert.ok(b, 'no Finish button'); return b; };
const off = (m: Mounted) => 'disabled' in finishButton(m).attributes;
const alerts = (m: Mounted) => (m.box.all() as Node_[]).filter((n) => n.attributes.role === 'alert').map((n) => n.textContent as string);
/** One alert only, with the server's reason (the button for the technical wording follows it). */
const saysWhyOnce = (m: Mounted) => {
  assert.equal(alerts(m).length, 1, alerts(m).join('|'));
  assert.ok(alerts(m)[0]!.startsWith(REASON), alerts(m)[0]);
};
const finished = (m: Mounted) => !!byText(m.box, 'button', 'Start the loop');
const click = async (m: Mounted) => { await press(finishButton(m)); await m.settle(); };

/** Answers that are given when the test says so. */
function holding() {
  const waiting: ((r: Response | null) => void)[] = [];
  return {
    answer: () => new Promise<Response | null>((give) => waiting.push(give)),
    held: () => waiting.length,
    give: (r: Response | null = null) => act(async () => waiting.shift()!(r)),
  };
}

test('a name whose save failed is sent once more, the project is finished after it, and Start has the new name', async (t) => {
  let left = 1;
  const m = await page(t, () => (left-- > 0 ? refusal() : null));
  await type(m, 'Better thing');
  await blur(m);
  await m.settle();
  assert.ok(note(m).startsWith(NOTE), note(m));
  await click(m);
  assert.deepEqual(m.writes(), [sentName('Better thing'), sentName('Better thing'), FINISH]);
  assert.ok(finished(m), m.view());
  assert.deepEqual(alerts(m), []);
  await press(byText(m.box, 'button', 'Start the loop'));
  await m.settle();
  assert.match(m.view(), /Better thing is running\./);
});

test('refused again: nothing is finished, one alert says why, the text stays marked and Finish can be pressed again', async (t) => {
  const m = await page(t, refusal);
  await type(m, 'Better thing');
  await blur(m);
  await m.settle();
  for (const sends of [2, 3]) {
    await click(m);
    assert.deepEqual(m.writes(), Array(sends).fill(sentName('Better thing')));
    assert.ok(!finished(m));
    saysWhyOnce(m);
    assert.equal(value(m), 'Better thing');
    assert.ok(note(m).startsWith(NOTE), note(m));
    assert.ok(!off(m));
  }
});

test('one text refused and a later one accepted: the reason is still said, once', async (t) => {
  let early = true;
  const m = await page(t, (c) => (early || 'repo_url' in c ? refusal() : null));
  await type(m, '/srv/thing', ADDRESS);
  await blur(m, ADDRESS);
  await type(m, 'Better thing');
  await blur(m);
  await m.settle();
  early = false;
  await click(m);
  assert.equal(m.writes().length, 4);
  assert.ok(!finished(m));
  saysWhyOnce(m);
  assert.equal(value(m, ADDRESS), '/srv/thing');
  assert.ok(note(m, ADDRESS).startsWith(NOTE));
  assert.ok(!note(m).startsWith(NOTE));
});

test('a save on its way is waited for, the button is off meanwhile and a second press sends nothing', async (t) => {
  const slow = holding();
  const m = await page(t, slow.answer);
  const settle = screenSettler(m.box, { quietMs: 40, held: slow.held });
  await type(m, 'Better thing');
  await blur(m);
  await press(finishButton(m));
  await settle();
  assert.ok(off(m));
  assert.match(m.view(), /Saving…/);
  await press(finishButton(m));
  await settle();
  assert.deepEqual(m.writes(), [sentName('Better thing')]);
  await slow.give();
  await settle();
  assert.deepEqual(m.writes(), [sentName('Better thing'), FINISH]);
  assert.ok(finished(m));
});

test('a save on its way that then fails keeps the page open', async (t) => {
  const slow = holding();
  const m = await page(t, slow.answer);
  const settle = screenSettler(m.box, { quietMs: 40, held: slow.held });
  await type(m, 'Better thing');
  await blur(m);
  await press(finishButton(m));
  await slow.give(refusal());
  await settle();
  assert.deepEqual(m.writes(), [sentName('Better thing')]);
  assert.ok(!finished(m));
  saysWhyOnce(m);
  assert.ok(!off(m));
  assert.doesNotMatch(m.view(), /Saving…/);
});

test('text typed during the wait is not left behind: nothing is finished', async (t) => {
  const slow = holding();
  const m = await page(t, slow.answer);
  const settle = screenSettler(m.box, { quietMs: 40, held: slow.held });
  await type(m, 'Better thing');
  await press(finishButton(m));
  await type(m, '/srv/newer', ADDRESS);
  await slow.give();
  await settle();
  assert.deepEqual(m.writes(), [sentName('Better thing')]);
  assert.ok(!finished(m));
  assert.equal(value(m, ADDRESS), '/srv/newer');
  assert.ok(!off(m));
});

test('text typed and not yet left is sent once by the press, which does not leave the box first', async (t) => {
  const m = await page(t);
  await type(m, 'Better thing');
  let held = false;
  await act(async () => props(finishButton(m)).onMouseDown({ preventDefault() { held = true; } }));
  assert.ok(held);
  await click(m);
  assert.deepEqual(m.writes(), [sentName('Better thing'), FINISH]);
  assert.ok(finished(m));
});

test('a choice that was refused before the press has gone back and does not hold Finish back', async (t) => {
  const m = await page(t, refusal);
  const radio = (v: string) => find(m.box, (n) => n.nodeName === 'INPUT' && props(n).type === 'radio' && props(n).value === v);
  await choose(radio('prototype'));
  await m.settle();
  assert.equal(props(radio('maintained')).checked, true);
  saysWhyOnce(m);
  await click(m);
  assert.deepEqual(m.writes(), [`${PATCH} ${JSON.stringify({ stage: 'prototype' })}`, FINISH]);
  assert.ok(finished(m));
});

test('a value that fails its own check keeps the page open, and nothing is finished', async (t) => {
  for (const bad of ['', 'x'.repeat(61)]) {
    const m = await page(t);
    await type(m, bad);
    await click(m);
    assert.deepEqual(m.writes(), []);
    assert.ok(!finished(m));
    assert.equal(value(m), bad);
    assert.equal(alerts(m).length, 1, alerts(m).join('|'));
    assert.ok(!off(m));
  }
});

test('guided steps: the sentence asks for the change again only when a choice went back', async (t) => {
  const AGAIN = 'That could not be saved. Check the connection, make the change again and press Next.';
  const KEPT = 'That could not be saved. Check the connection and press Next.';
  const wizard = () => draw(t, 'guided', () => createElement(Wizard, {
    kind: 'project', values: FULL, choices: { machines: [{ value: 'm1', label: 'This laptop' }, { value: 'm2', label: 'The other one' }] },
    onChange: () => false, onDone: () => {},
  }));
  const next = async (m: Mounted) => { const f = find(m.box, (n) => n.nodeName === 'FORM')!; await act(async () => props(f).onSubmit({ preventDefault() {} })); await m.settle(); };

  const typed = await wizard();
  await type(typed, '/srv/thing', ADDRESS);
  await next(typed);
  assert.deepEqual(alerts(typed), [KEPT]);

  const chosen = await wizard();
  await next(chosen);
  await next(chosen);
  const select = control(chosen, 'Runs on');
  await act(async () => props(select).onChange({ target: { value: 'm2' }, currentTarget: select }));
  await next(chosen);
  assert.deepEqual(alerts(chosen), [AGAIN]);
});
