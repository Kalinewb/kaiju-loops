// A project's page: a loop that is stopping can be stopped now, with Undo, and the keyboard goes on to its Start.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { loop, button, posts } from './helpers/web-loop.ts';
import type { M } from './helpers/web-loop.ts';
import { dialogs, find, json, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { until } from './helpers/settle.ts';
import type { ProjectLoopEntry } from '../shared/loops.ts';

const URL = '/api/projects/p1/loops';
const STOP = '/api/project-loops/loop-abc-1/stop';
const why = { code: 'loop_stopped_owner', tech: 'stopped · by the owner', plain: 'Stopped by you.' };
const entry = (id: string, name: string, o: Partial<ProjectLoopEntry> = {}): ProjectLoopEntry => ({
  id, project_id: 'p1', name, job: 'build', wakes: 'always', wakes_arg: null, state: 'stopped',
  limits: { goal: 'steady', week_share: 50, engineers_max: 2, reserve_pct: 20 }, people: [], reason: why, ...o,
});
const BUILD = entry('p1', 'Build', { state: 'running' });
const CARE = entry('loop-abc-1', 'Look after', { job: 'maintain', state: 'stopping' });
const LOOK = entry('loop-abc-2', 'Look around', { job: 'check', wakes: 'daily', state: 'stopping' });

async function reread(m: M) {
  const { markStale } = await import('../web/src/lib/resource.ts');
  await act(async () => markStale());
  await m.settle();
}
/** The project's page over a list the test can change, as the server's answer changes after a press. */
async function page(t: TestContext, list: ProjectLoopEntry[], mode: 'simple' | 'advanced' = 'simple') {
  const m = await loop(t, [], mode);
  const server = { list };
  m.net.on('GET /api/loops', () => ({ loops: [{ project_id: 'p1', name: 'Notch', setup_state: 'ready', state: 'stopped', reason: why }] }));
  m.net.on(`GET ${URL}`, () => ({ loops: server.list }));
  await reread(m);
  return { m, server };
}
type Page = Awaited<ReturnType<typeof page>>;
/** The server stops 'Look after' and records it as change c1. */
function answersStop({ m, server }: Page) {
  m.net.on(`POST ${STOP}`, () => {
    server.list = server.list.map((l) => l.id === CARE.id ? { ...l, state: 'stopped' } : l);
    return new Response(JSON.stringify({ ...CARE, state: 'stopped' }), { status: 200, headers: { 'x-change-id': 'c1' } });
  });
}
const row = (m: M, name: string) => find(m.box, (n) => n.nodeName === 'LI' && (n.all() as Node_[]).some((x) => x.nodeName === 'H3' && x.textContent === name))!;
const chip = (m: M, name: string) => (find(row(m, name), (n) => n.nodeName === 'H3')!.parentNode!.childNodes[1] as Node_).textContent;
/** The screen reads again a moment after a change, so wait for the row to be drawn from that read. */
const redrawn = (m: M) => until(() => chip(m, 'Look after') === 'Paused', 'Look after paused', { screen: m.box });
const focused = (m: M) => (m.box.ownerDocument as any).activeElement as Node_;

test('only a stopping row has Stop now, before Start', async (t) => {
  const { m } = await page(t, [
    entry('p1', 'Build', { state: 'stopping' }), CARE, entry('a', 'Runs', { state: 'running' }),
    entry('b', 'Waits'), entry('c', 'New', { state: 'setting_up' }),
  ]);
  for (const name of ['Build', 'Look after']) {
    const names = (row(m, name).all() as Node_[]).filter((n) => n.nodeName === 'BUTTON').map((n) => n.attributes['aria-label']).filter(Boolean);
    assert.deepEqual(names, [`Stop now: ${name}`, `Start: ${name}`]);
  }
  for (const name of ['Runs', 'Waits', 'New']) assert.equal(button(m, `Stop now: ${name}`), undefined, name);
});

test('Stop now sends one request to its own loop, says it is paused with Undo, and the keyboard goes to Start', async (t) => {
  const p = await page(t, [BUILD, CARE, LOOK]);
  const { m } = p;
  answersStop(p);
  m.net.on('POST /api/undo/c1', () => ({ ok: true }));
  const before = [row(m, 'Build').textContent, row(m, 'Look around').textContent];
  const stop = button(m, 'Stop now: Look after');
  await act(async () => { stop.focus(); const e = { currentTarget: stop }; props(stop).onClick(e); props(stop).onClick(e); });
  await redrawn(m);
  assert.deepEqual(posts(m).map((s) => s.path), [STOP]);
  assert.match(m.view(), /Look after is paused\./);
  assert.equal(chip(m, 'Look after'), 'Paused');
  assert.equal(button(m, 'Stop now: Look after'), undefined);
  assert.ok(focused(m) === button(m, 'Start: Look after'), 'the keyboard is on Start');
  assert.deepEqual([row(m, 'Build').textContent, row(m, 'Look around').textContent], before);
  assert.equal(dialogs(m.box).length, 0);
  await press(button(m, 'Undo')); await m.settle();
  assert.equal(posts(m).at(-1)!.path, '/api/undo/c1');
});

test('the keyboard goes to Start when a loop stops by itself while on Stop now', async (t) => {
  const { m, server } = await page(t, [CARE]);
  button(m, 'Stop now: Look after').focus();
  server.list = [{ ...CARE, state: 'stopped' }];
  await reread(m);
  assert.ok(focused(m) === button(m, 'Start: Look after'), 'the keyboard is on Start');
});

test('the keyboard is not taken from anywhere else', async (t) => {
  const p = await page(t, [BUILD, CARE]);
  const { m, server } = p;
  answersStop(p);
  const stop = button(m, 'Stop now: Look after');
  const other = button(m, 'Pause: Build');
  await act(async () => { stop.focus(); props(stop).onClick({ currentTarget: stop }); other.focus(); });
  await redrawn(m);
  assert.ok(focused(m) === other);

  server.list = [BUILD, CARE];
  await reread(m);
  server.list = [BUILD, { ...CARE, state: 'stopped' }];
  await reread(m);
  assert.ok(focused(m) === other, 'a loop that stops by itself takes nothing either');
});

for (const mode of ['simple', 'advanced'] as const) {
  test(`a refusal shows both wordings and Stop now stays (${mode})`, async (t) => {
    const { m } = await page(t, [CARE], mode);
    const plain = 'That did not work. Nothing was changed.';
    const tech = 'refused · loop_busy';
    m.net.on(`POST ${STOP}`, () => json(409, { error: plain, code: 'loop_busy', tech, plain }));
    await press(button(m, 'Stop now: Look after')); await m.settle();
    const view = m.view();
    assert.ok(view.includes(mode === 'simple' ? plain : tech), view);
    if (mode === 'advanced' && view.includes(plain)) assert.ok(view.indexOf(tech) < view.indexOf(plain), view);
    assert.ok(button(m, 'Stop now: Look after'));
    assert.equal(chip(m, 'Look after'), 'Stopping');
    assert.equal(dialogs(m.box).length, 0);
  });
}
