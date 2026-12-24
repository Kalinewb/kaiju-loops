// "Add a project": what is typed or not saved stays when the person switches between "Guided" and "All settings", for
// that project only, and "Finish" says when VibMngr was not reached (UX: Postel's Law, Zeigarnik effect).
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { screenSettler } from './helpers/settle.ts';
import { words } from '../shared/words.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

type View = 'guided' | 'all';
const FULL = { repo_url: 'https://github.com/someone/thing', name: 'Thing', machine_id: 'm1', stage: 'maintained' };
const ADDRESS = 'Where is the code?';
const NOTE = words('setting_not_saved').plain;
const REASON = 'That folder has no code in it.';
const NOT_REACHED = "Can't reach VibMngr right now. Check your connection, then try again.";
const OWN = 'That could not be saved. Check the connection and press Next.';
const PATCH = 'PATCH /api/projects/p2';
const FINISH = 'POST /api/projects/p2/finish';

/** How the server takes one save: it keeps it, refuses it with a reason, or is not reached. */
type Kind = 'ok' | 'refused' | 'lost';
type Answer = (change: Record<string, unknown>) => Kind | Promise<Kind>;

/** The real screen on one unfinished project (or none), against a server that keeps what it accepts. */
async function page(t: TestContext, view: View, o: { answer?: Answer; drafts?: boolean } = {}) {
  let answer: Answer = o.answer ?? (() => 'ok');
  const values: Record<string, unknown> = { ...FULL };
  let id = o.drafts === false ? null : 'p2';
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  await act(async () => setMe(null));
  const m: Mounted = await mount(t, () => createElement(Later), { me: null });
  const save = async (change: Record<string, unknown>) => {
    const kind = await answer(change);
    if (kind === 'lost') throw new TypeError('offline');
    if (kind === 'refused') return json(400, { error: REASON, tech: 'repo_url: not a git repository' });
    Object.assign(values, change);
    return null;
  };
  m.net.on('GET /api/projects', () => ({ projects: id ? [{ id, name: values.name, setup_state: 'setting_up', values: { ...values } }] : [], choices: { machines: [{ value: 'm1', label: 'This laptop' }] } }));
  m.net.on('POST /api/projects', async (change) => {
    for (const key of Object.keys(values)) delete values[key];
    const refused = await save(change);
    if (refused) return refused;
    id = 'p1';
    return { id, values: { ...values } };
  });
  for (const p of ['p1', 'p2']) m.net.on(`PATCH /api/projects/${p}`, async (change) => (await save(change)) ?? { id: p, values: { ...values } });
  m.net.on(FINISH, () => ({ id: 'p2', setup_state: 'ready' }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: view }); show(true); });
  await m.settle();
  return Object.assign(m, {
    serve: (next: Answer) => { answer = next; },
    /** What was written to projects, in order. */
    writes: () => m.net.sent.filter((s) => s.method !== 'GET' && s.path.startsWith('/api/projects')).map((s) => `${s.method} ${s.path}`),
  });
}
type Page = Awaited<ReturnType<typeof page>>;

const nodes = (m: Page) => m.box.all() as Node_[];
function control(m: Page, label = ADDRESS): Node_ {
  const l = find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent === label && 'for' in n.attributes);
  const c = l && find(m.box, (n) => n.attributes.id === l.attributes.for);
  assert.ok(c, `no control named "${label}"`);
  return c;
}
const value = (m: Page, label = ADDRESS) => props(control(m, label)).value;
const note = (m: Page, label = ADDRESS) => {
  const id = control(m, label).attributes['aria-describedby'];
  return find(m.box, (n) => n.attributes.id === id)!.textContent as string;
};
const marked = (m: Page, label = ADDRESS) => note(m, label).startsWith(NOTE);
const type = async (m: Page, text: string, label = ADDRESS) => { const c = control(m, label); await act(async () => props(c).onChange({ target: { value: text }, currentTarget: c })); };
const blur = async (m: Page, label = ADDRESS) => { const c = control(m, label); await act(async () => props(c).onBlur({ target: c })); };
const alerts = (m: Page) => nodes(m).filter((n) => n.attributes.role === 'alert').map((n) => n.textContent as string);
/** One alert only, that begins with `says` (a button for the technical wording may follow). */
const saysOnce = (m: Page, says: string) => {
  assert.equal(alerts(m).length, 1, alerts(m).join('|'));
  assert.ok(alerts(m)[0]!.startsWith(says), alerts(m)[0]);
};
const step = (m: Page) => Number(/Step (\d+) of 4/.exec(m.view())?.[1] ?? 0);
/** Presses the switch. With an answer held back, `settle` is a screenSettler: the usual wait would not end. */
const to = async (m: Page, view: View, settle: () => Promise<unknown> = m.settle) => {
  await choose(find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.type === 'radio' && props(n).value === view));
  await settle();
  assert.equal(step(m) > 0, view === 'guided', `the ${view} view is not shown`);
};
const next = async (m: Page) => { const f = find(m.box, (n) => n.nodeName === 'FORM' && /Step \d/.test(n.textContent))!; await act(async () => props(f).onSubmit({ preventDefault() {} })); };
const finish = (m: Page) => press(byText(m.box, 'button', 'Finish'));
const finished = (m: Page) => !!byText(m.box, 'button', 'Start the loop');
const other = (view: View): View => (view === 'guided' ? 'all' : 'guided');

/** Answers that are given when the test says so. */
function holding() {
  const waiting: ((k: Kind) => void)[] = [];
  return {
    answer: () => new Promise<Kind>((give) => waiting.push(give)),
    held: () => waiting.length,
    give: (k: Kind) => act(async () => waiting.shift()!(k)),
  };
}

for (const view of ['guided', 'all'] as const) {
  test(`from ${view}: text typed and not yet saved is in the same field of the other view, and back`, async (t) => {
    const m = await page(t, view);
    await type(m, '/srv/typed');
    await to(m, other(view));
    assert.equal(value(m), '/srv/typed');
    assert.ok(!marked(m));
    assert.deepEqual(m.writes(), [], 'switching alone saves nothing');
    await type(m, '/srv/typed-again');
    await to(m, view);
    assert.equal(value(m), '/srv/typed-again');
    assert.deepEqual(m.writes(), []);
  });
}

test('a value that fails its check keeps its text and its reason after the switch', async (t) => {
  const m = await page(t, 'all');
  await type(m, 'x'.repeat(61), 'Name');
  await blur(m, 'Name');
  const said = note(m, 'Name');
  assert.equal(alerts(m).length, 1);
  await to(m, 'guided');
  await next(m);
  await m.settle();
  assert.equal(step(m), 2);
  assert.equal(value(m, 'Name'), 'x'.repeat(61));
  assert.equal(note(m, 'Name'), said);
  saysOnce(m, said);
});

test('refused in the guided steps: text, mark and reason are on the all-settings page', async (t) => {
  for (const toldByNext of [false, true]) {
    const m = await page(t, 'guided', { answer: () => 'refused' });
    await type(m, '/srv/nothing');
    await blur(m);
    await m.settle();
    if (toldByNext) { await next(m); await m.settle(); }
    assert.ok(marked(m));
    saysOnce(m, REASON);
    await to(m, 'all');
    assert.equal(value(m), '/srv/nothing');
    assert.ok(marked(m), note(m));
    saysOnce(m, REASON);
  }
});

test('refused on the all-settings page: text, mark and reason are in the guided steps, and Next tells it once', async (t) => {
  const m = await page(t, 'all', { answer: (c) => ('repo_url' in c ? 'refused' : 'ok') });
  await type(m, '/srv/nothing');
  await blur(m);
  await m.settle();
  // A later save that goes through clears the line at the top. The reason still belongs to the marked text.
  await type(m, 'Better thing', 'Name');
  await blur(m, 'Name');
  await m.settle();
  assert.deepEqual(alerts(m), []);
  await to(m, 'guided');
  assert.equal(value(m), '/srv/nothing');
  assert.ok(marked(m), note(m));
  saysOnce(m, REASON);
  await next(m);
  await m.settle();
  assert.equal(step(m), 1);
  saysOnce(m, REASON);
});

for (const view of ['guided', 'all'] as const) {
  test(`from ${view}: a save on its way during the switch that then fails is shown in the other view`, async (t) => {
    const slow = holding();
    const m = await page(t, view, { answer: slow.answer });
    const settle = screenSettler(m.box, { quietMs: 40, held: slow.held });
    await type(m, '/srv/slow');
    await blur(m);
    await to(m, other(view), settle);
    assert.equal(value(m), '/srv/slow');
    assert.ok(!marked(m));
    await slow.give('refused');
    await settle();
    assert.equal(value(m), '/srv/slow');
    assert.ok(marked(m), note(m));
    saysOnce(m, REASON);
  });

  test(`from ${view}: a save on its way during the switch that succeeds leaves no mark`, async (t) => {
    const slow = holding();
    const m = await page(t, view, { answer: slow.answer });
    const settle = screenSettler(m.box, { quietMs: 40, held: slow.held });
    await type(m, '/srv/slow');
    await blur(m);
    await to(m, other(view), settle);
    await slow.give('ok');
    await settle();
    assert.equal(value(m), '/srv/slow');
    assert.ok(!marked(m));
    assert.deepEqual(alerts(m), []);
    assert.deepEqual(m.writes(), [PATCH]);
  });
}

test('Next was waiting when the view was switched: Finish on the other view still sees that the save failed', async (t) => {
  const slow = holding();
  const m = await page(t, 'guided', { answer: slow.answer });
  const settle = screenSettler(m.box, { quietMs: 40, held: slow.held });
  await type(m, '/srv/slow');
  await next(m);
  await to(m, 'all', settle);
  await finish(m);
  await slow.give('refused');
  await settle();
  assert.deepEqual(m.writes(), [PATCH], 'nothing was finished');
  assert.ok(!finished(m));
  assert.ok(marked(m));
  saysOnce(m, REASON);
});

test('another project starts with nothing typed, refused or on its way', async (t) => {
  for (const view of ['guided', 'all'] as const) {
    const slow = holding();
    const m = await page(t, view, { answer: () => 'refused' });
    const settle = screenSettler(m.box, { quietMs: 40, held: slow.held });
    await type(m, '/srv/refused');
    await blur(m);
    await m.settle();
    await to(m, other(view));
    await to(m, view);
    assert.ok(marked(m));
    if (view === 'all') await type(m, 'Typed only', 'Name');
    m.serve(slow.answer);
    await type(m, '/srv/waiting');
    await blur(m);
    await press(byText(m.box, 'button', 'Start another project'));
    await settle();
    for (const shown of [view, other(view)]) {
      if (shown !== view) await to(m, shown, settle);
      assert.equal(value(m), '', shown);
      assert.ok(!marked(m), shown);
      assert.deepEqual(alerts(m), [], shown);
      if (shown === 'all') assert.equal(value(m, 'Name'), '');
    }
    await slow.give('ok');
    await settle();
    assert.equal(value(m), '');
  }
});

test('a project that is only just made keeps what was typed for it', async (t) => {
  const m = await page(t, 'all', { drafts: false });
  await type(m, 'Not sent yet', 'Name');
  await type(m, '/srv/first');
  await blur(m);
  await m.settle();
  assert.deepEqual(m.writes(), ['POST /api/projects']);
  assert.equal(value(m, 'Name'), 'Not sent yet');
  await to(m, 'guided');
  await next(m);
  await m.settle();
  assert.equal(value(m, 'Name'), 'Not sent yet');
});

/** Both boxes refused once, so the next press of Finish sends the two again. */
async function twoUnsaved(m: Page) {
  m.serve(() => 'refused');
  await type(m, '/srv/thing');
  await blur(m);
  await type(m, 'Better thing', 'Name');
  await blur(m, 'Name');
  await m.settle();
}

test('all settings: one save of a press of Finish does not reach VibMngr while another does, and it is said', async (t) => {
  // Lost first and then saved, and the other way round: a save that goes through must not clear the line.
  for (const lost of ['repo_url', 'name']) {
    const m = await page(t, 'all');
    await twoUnsaved(m);
    m.serve((c) => (lost in c ? 'lost' : 'ok'));
    await finish(m);
    await m.settle();
    assert.ok(!finished(m));
    assert.ok(!m.writes().includes(FINISH));
    assert.deepEqual(alerts(m), [NOT_REACHED]);
    m.serve(() => 'ok');
    await finish(m);
    await m.settle();
    assert.equal(m.writes().at(-1), FINISH);
    assert.ok(finished(m), m.view());
  }
});

test('all settings: a save that was made in the guided steps and is lost during Finish is said too', async (t) => {
  const slow = holding();
  const m = await page(t, 'guided', { answer: slow.answer });
  const settle = screenSettler(m.box, { quietMs: 40, held: slow.held });
  await type(m, '/srv/slow');
  await blur(m);
  await to(m, 'all', settle);
  await type(m, 'Better thing', 'Name');
  await finish(m);
  await slow.give('lost');
  await slow.give('ok');
  await settle();
  assert.ok(!finished(m));
  assert.deepEqual(alerts(m), [NOT_REACHED]);
});

test('guided steps: a server that is not reached is told in one sentence, not two', async (t) => {
  for (const leaveFirst of [false, true]) {
    const m = await page(t, 'guided', { answer: () => 'lost' });
    await type(m, '/srv/thing');
    if (leaveFirst) {
      await blur(m);
      await m.settle();
      assert.deepEqual(alerts(m), [NOT_REACHED]);
    }
    await next(m);
    await m.settle();
    assert.equal(step(m), 1);
    assert.deepEqual(alerts(m), [OWN]);
    m.serve(() => 'ok');
    await next(m);
    await m.settle();
    assert.equal(step(m), 2);
    assert.deepEqual(alerts(m), []);
  }
});
