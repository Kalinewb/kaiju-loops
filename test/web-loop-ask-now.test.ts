// A project's page: a running loop that looks only when asked has 'Ask now', and 'Add a loop' offers that moment.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { loop, button, posts } from './helpers/web-loop.ts';
import type { M } from './helpers/web-loop.ts';
import { choose, dialogs, find, json, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { until } from './helpers/settle.ts';
import type { ProjectLoopEntry } from '../shared/loops.ts';

const URL = '/api/projects/p1/loops';
const ASK = '/api/project-loops/loop-abc-1/ask';
const why = { code: 'loop_check_on_ask', tech: 'running · looks when asked', plain: 'Running. It looks around when you ask.' };
const askedWhy = { code: 'loop_check_asked', tech: 'running · asked', plain: 'Running. You asked it to look around.' };
const entry = (id: string, name: string, o: Partial<ProjectLoopEntry> = {}): ProjectLoopEntry => ({
  id, project_id: 'p1', name, job: 'check', wakes: 'on_ask', wakes_arg: null, state: 'running',
  limits: { goal: 'steady', week_share: 50, engineers_max: 2, reserve_pct: 20 }, people: [], asked: false, reason: why, ...o,
});
const BUILD = entry('p1', 'Build', { job: 'build', wakes: 'always' });
const ASKS = entry('loop-abc-1', 'Checks when you ask');
const NAME = 'Ask now: Checks when you ask';

async function reread(m: M) {
  const { markStale } = await import('../web/src/lib/resource.ts');
  await act(async () => markStale());
  await m.settle();
}
/** The project's page over a list the test can change, as the server's answer changes after a press. */
async function page(t: TestContext, list: ProjectLoopEntry[], mode: 'simple' | 'advanced' = 'simple') {
  const m = await loop(t, [], mode);
  const server = { list };
  m.net.on('GET /api/loops', () => ({ loops: [{ project_id: 'p1', name: 'Notch', setup_state: 'ready', state: 'running', reason: why }] }));
  m.net.on(`GET ${URL}`, () => ({ loops: server.list }));
  await reread(m);
  return { m, server };
}
const changed = (body: object, id: string) => new Response(JSON.stringify(body), { status: 200, headers: { 'x-change-id': id } });
const row = (m: M, name: string) => find(m.box, (n) => n.nodeName === 'LI' && (n.all() as Node_[]).some((x) => x.nodeName === 'H3' && x.textContent === name))!;
const names = (m: M, name: string) => (row(m, name).all() as Node_[]).filter((n) => n.nodeName === 'BUTTON').map((n) => n.attributes['aria-label']).filter(Boolean);
const focused = (m: M) => (m.box.ownerDocument as any).activeElement as Node_;
/** A press with the keyboard on the button. */
const keyPress = (el: Node_) => act(async () => { el.focus(); const e = { currentTarget: el }; props(el).onClick(e); props(el).onClick(e); });

test('only a running loop that looks when asked has Ask now, before Pause', async (t) => {
  const { m } = await page(t, [
    BUILD, ASKS, entry('a', 'Waits', { state: 'stopped' }), entry('b', 'Ends', { state: 'stopping' }), entry('c', 'Daily', { wakes: 'daily' }),
  ]);
  assert.deepEqual(names(m, 'Checks when you ask').slice(0, 2), [NAME, 'Pause: Checks when you ask']);
  assert.equal(button(m, NAME).textContent, 'Ask now');
  for (const name of ['Build', 'Waits', 'Ends', 'Daily']) assert.equal(button(m, `Ask now: ${name}`), undefined, name);
});

test('two quick presses ask once, and the notice offers Undo', async (t) => {
  const { m, server } = await page(t, [BUILD, ASKS]);
  m.net.on(`POST ${ASK}`, () => {
    server.list = [BUILD, { ...ASKS, asked: true, reason: askedWhy }];
    return changed(server.list[1], 'c1');
  });
  m.net.on('POST /api/undo/c1', () => ({ ok: true }));
  await keyPress(button(m, NAME));
  await until(() => !button(m, NAME), 'Ask now gone', { screen: m.box });
  assert.deepEqual(posts(m).map((s) => `${s.method} ${s.path}`), [`POST ${ASK}`]);
  assert.match(m.view(), /Checks when you ask was asked to look around\./);
  assert.equal(dialogs(m.box).length, 0);
  await press(button(m, 'Undo')); await m.settle();
  assert.equal(posts(m).at(-1)!.path, '/api/undo/c1');
});

test('while asked the button is gone, the reason shows and the keyboard is on Pause; afterwards it is back', async (t) => {
  const { m, server } = await page(t, [BUILD, ASKS]);
  m.net.on(`POST ${ASK}`, () => {
    server.list = [BUILD, { ...ASKS, asked: true, reason: askedWhy }];
    return changed(server.list[1], 'c1');
  });
  await keyPress(button(m, NAME));
  await until(() => !button(m, NAME), 'Ask now gone', { screen: m.box });
  assert.ok(row(m, 'Checks when you ask').textContent.includes(askedWhy.plain));
  assert.ok(focused(m) === button(m, 'Pause: Checks when you ask'), 'the keyboard is on Pause');
  server.list = [BUILD, ASKS];
  await reread(m);
  assert.ok(button(m, NAME));
});

test('the keyboard goes to Pause when the loop is asked from somewhere else', async (t) => {
  const { m, server } = await page(t, [ASKS]);
  button(m, NAME).focus();
  server.list = [{ ...ASKS, asked: true, reason: askedWhy }];
  await reread(m);
  assert.ok(focused(m) === button(m, 'Pause: Checks when you ask'), 'the keyboard is on Pause');
});

test('a keyboard that has gone elsewhere is left there', async (t) => {
  const { m, server } = await page(t, [BUILD, ASKS]);
  m.net.on(`POST ${ASK}`, () => {
    server.list = [BUILD, { ...ASKS, asked: true, reason: askedWhy }];
    return changed(server.list[1], 'c1');
  });
  const ask = button(m, NAME);
  const other = button(m, 'Pause: Build');
  await act(async () => { ask.focus(); props(ask).onClick({ currentTarget: ask }); other.focus(); });
  await until(() => !button(m, NAME), 'Ask now gone', { screen: m.box });
  assert.ok(focused(m) === other);
});

for (const mode of ['simple', 'advanced'] as const) {
  test(`a refusal shows both wordings and Ask now stays (${mode})`, async (t) => {
    const { m } = await page(t, [ASKS], mode);
    const plain = 'This loop cannot be asked to look around. Nothing was changed.';
    const tech = 'refused · loop_ask_moment';
    m.net.on(`POST ${ASK}`, () => json(409, { error: plain, code: 'loop_ask_moment', tech, plain }));
    await press(button(m, NAME)); await m.settle();
    const view = m.view();
    assert.ok(view.includes(mode === 'simple' ? plain : tech), view);
    if (mode === 'advanced' && view.includes(plain)) assert.ok(view.indexOf(tech) < view.indexOf(plain), view);
    assert.ok(button(m, NAME));
    assert.equal(dialogs(m.box).length, 0);
  });
}

test('a loop added with "Only when I ask" is sent as on_ask', async (t) => {
  const { m } = await page(t, [BUILD]);
  const form = () => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === 'Add a loop')!;
  const radio = (value: string) => find(form(), (n) => n.nodeName === 'INPUT' && props(n).value === value)!;
  await press(button(m, 'Add a loop'));
  await choose(radio('check'));
  await press(button(m, 'Next'));
  assert.match(form().textContent, /When ideas run low.*Only when I ask/);
  await choose(radio('on_ask'));
  await press(button(m, 'Next'));
  await press(button(m, 'Next'));
  m.net.on(`POST ${URL}`, () => changed(entry('n', 'Look around', { state: 'stopped' }), 'c2'));
  await act(async () => { props(button(m, 'Add')).onClick({ preventDefault() {} }); });
  await m.settle();
  assert.deepEqual(posts(m).map((s) => (s.body as { wakes: string }).wakes), ['on_ask']);
  assert.equal(dialogs(m.box).length, 0);
});
