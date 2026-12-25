// A project's page: 'Change' on a loop also shows who works in it without belonging there, so they can be taken out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { loop, button, posts } from './helpers/web-loop.ts';
import type { M } from './helpers/web-loop.ts';
import { dialogs, find, json, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { LoopPerson, ProjectLoopEntry } from '../shared/loops.ts';

const PATCH = '/api/project-loops/loop-abc-1';
const UNUSUAL = 'Not usual in this loop. Untick to take them out.';
const LOOKERS = 'Testers and auditors look around at a moment you choose. Add a loop that looks around for them.';
const why = { code: 'loop_stopped_owner', tech: 'stopped · by the owner', plain: 'Stopped by you.' };
const person = (template: string, count = 1, working = true): LoopPerson => ({ id: `id-${template}`, name: template, template, count, working });
const entry = (people: LoopPerson[], o: Partial<ProjectLoopEntry> = {}): ProjectLoopEntry => ({
  id: 'loop-abc-1', project_id: 'p1', name: 'Look after', job: 'maintain', wakes: 'always', wakes_arg: null, state: 'stopped',
  limits: { goal: 'steady', week_share: 50, engineers_max: 2, reserve_pct: 20 }, people, reason: why, ...o,
});

/** The project's page with one loop and its 'Change' form open. */
async function opened(t: TestContext, changed: ProjectLoopEntry) {
  const m = await loop(t, []);
  m.net.on('GET /api/loops', () => ({ loops: [{ project_id: 'p1', name: 'Notch', setup_state: 'ready', state: 'stopped', reason: why }] }));
  m.net.on('GET /api/projects/p1/loops', () => ({ loops: [changed] }));
  m.net.on(`PATCH ${PATCH}`, () => new Response(JSON.stringify(changed), { status: 200, headers: { 'x-change-id': 'c1' } }));
  const { markStale } = await import('../web/src/lib/resource.ts');
  await act(async () => markStale());
  await m.settle();
  await press(button(m, `Change: ${changed.name}`));
  return m;
}
const formNamed = (m: M, label: string) => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === label)!;
const form = (m: M) => formNamed(m, 'Change Look after');
const boxes = (f: Node_) => (f.all() as Node_[]).filter((n) => n.nodeName === 'INPUT' && props(n).type === 'checkbox');
const box = (f: Node_, template: string) => boxes(f).find((n) => props(n).value === template)!;
const ticked = (f: Node_) => boxes(f).filter((n) => props(n).checked).map((n) => props(n).value);
const tick = (f: Node_, template: string) => act(async () => { props(box(f, template)).onChange(); });
const saysUnusual = (f: Node_) => boxes(f).filter((n) => (n.parentNode as Node_).textContent.includes(UNUSUAL)).map((n) => props(n).value);
const times = (f: Node_) => f.textContent.split(LOOKERS).length - 1;
const save = async (m: M) => { await press(button(m, 'Save')); await m.settle(); };
const sent = (m: M) => posts(m).map((s) => [s.method, s.path, s.body]);

test('a tester in a maintenance loop has a ticked box that says they are not usual there', async (t) => {
  const m = await opened(t, entry([person('engineer', 2), person('qa-tester')]));
  assert.deepEqual(ticked(form(m)).sort(), ['engineer', 'qa-tester']);
  assert.deepEqual(saysUnusual(form(m)), ['qa-tester']);
  assert.equal(dialogs(m.box).length, 0);
});

test('unticking the tester sends only the engineer with the stored count, with Undo', async (t) => {
  const m = await opened(t, entry([person('engineer', 2), person('qa-tester')]));
  m.net.on('POST /api/undo/c1', () => ({ ok: true }));
  await tick(form(m), 'qa-tester');
  assert.ok(box(form(m), 'qa-tester'), 'the box stays after it is unticked');
  await save(m);
  assert.deepEqual(sent(m), [['PATCH', PATCH, { people: [{ template: 'engineer', count: 2 }] }]]);
  await press(button(m, 'Undo')); await m.settle();
  assert.equal(posts(m).at(-1)!.path, '/api/undo/c1');
  assert.equal(dialogs(m.box).length, 0);
});

test('a loop with only a tester takes an engineer in their place, and nobody ticked is not sent', async (t) => {
  const m = await opened(t, entry([person('qa-tester')]));
  await tick(form(m), 'qa-tester');
  await save(m);
  assert.match(form(m).textContent, /Choose at least one person\./);
  assert.deepEqual(sent(m), []);
  await tick(form(m), 'engineer');
  await save(m);
  assert.deepEqual(sent(m), [['PATCH', PATCH, { people: [{ template: 'engineer', count: 2 }] }]]);
  assert.equal(dialogs(m.box).length, 0);
});

test('a person who rests in the loop and is not offered gets no box', async (t) => {
  const m = await opened(t, entry([person('engineer'), person('qa-tester', 1, false)]));
  assert.equal(box(form(m), 'qa-tester'), undefined);
  assert.deepEqual(saysUnusual(form(m)), []);
});

test('Change and Add a loop each say once where testers and auditors belong', async (t) => {
  const m = await opened(t, entry([person('engineer')]));
  assert.equal(times(form(m)), 1);
  await press(button(m, 'Add a loop'));
  await press(button(m, 'Next'));
  assert.equal(times(formNamed(m, 'Add a loop')), 1);
  assert.deepEqual(saysUnusual(formNamed(m, 'Add a loop')), []);
});

test('Change on a loop that looks around says nothing about testers and auditors', async (t) => {
  const m = await opened(t, entry([person('qa-tester')], { job: 'check', wakes: 'daily' }));
  assert.equal(times(form(m)), 0);
});

test('a refused save keeps the form open with its ticks', async (t) => {
  const m = await opened(t, entry([person('engineer', 2), person('qa-tester')]));
  m.net.on(`PATCH ${PATCH}`, () => json(400, { error: 'That cannot be done. Nothing was changed.' }));
  await tick(form(m), 'qa-tester');
  await save(m);
  assert.match(m.view(), /Nothing was changed\./);
  assert.deepEqual(ticked(form(m)), ['engineer']);
  assert.ok(box(form(m), 'qa-tester'));
  assert.equal(dialogs(m.box).length, 0);
});
