// "People" on an added loop's row of a project's page: who is in that loop, changed there as in the Build loop.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { loopAndTeam as loop, button, posts, type } from './helpers/web-loop.ts';
import type { M } from './helpers/web-loop.ts';
import { byText, dialogs, find, json, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { ProjectLoopEntry } from '../shared/loops.ts';
import type { PersonRow } from '../web/src/screens/loop/People.tsx';

const why = { code: 'loop_stopped_owner', tech: 'stopped · by the owner', plain: 'Stopped by you.' };
const entry = (id: string, name: string, o: Partial<ProjectLoopEntry> = {}): ProjectLoopEntry => ({
  id, project_id: 'p1', name, job: 'build', wakes: 'always', wakes_arg: null, state: 'stopped',
  limits: { goal: 'steady', week_share: 50, engineers_max: 2, reserve_pct: 20 }, people: [], reason: why, ...o,
});
const BUILD = entry('p1', 'Build', { state: 'running' });
const CARE = entry('loop-abc-1', 'Look after', { job: 'maintain' });
const LOOK = entry('loop-abc-2', 'Look around', { job: 'check', wakes: 'daily' });

const person = (id: string, name: string, o: Partial<PersonRow> = {}): PersonRow => ({
  id, template: 'custom', name, jobLine: `${name} does things.`, instructions: '', may: 'code', runs: 'always', runsArg: null,
  providerId: null, modelTier: 'standard', modelId: null, effort: 'medium', spendShare: 5, count: 1, working: true, sort: 1, ...o,
});

const CARE_PEOPLE = '/api/project-loops/loop-abc-1/people';
const LOOK_PEOPLE = '/api/project-loops/loop-abc-2/people';
const NO_DIALOG = 0;

async function page(t: TestContext, mode: 'simple' | 'advanced' = 'simple') {
  const m = await loop(t, [], mode);
  const stored = { care: [person('m1', 'Maintainer')], look: [person('t1', 'Tester', { may: 'read', template: 'qa-tester' })] };
  m.net.on('GET /api/loops', () => ({ loops: [{ project_id: 'p1', name: 'Notch', setup_state: 'ready', state: 'stopped', reason: why }] }));
  m.net.on('GET /api/projects/p1/loops', () => ({ loops: [BUILD, CARE, LOOK] }));
  m.net.on(`GET ${CARE_PEOPLE}`, () => ({ people: stored.care, choices: { providers: [] } }));
  m.net.on(`GET ${LOOK_PEOPLE}`, () => ({ people: stored.look, choices: { providers: [] } }));
  await stale(m);
  return { ...m, stored };
}
async function stale(m: M, topic?: 'loops') {
  const { markStale } = await import('../web/src/lib/resource.ts');
  await act(async () => markStale(topic));
  await m.settle();
}
const row = (m: M, name: string) => find(m.box, (n) => n.nodeName === 'LI' && (n.all() as Node_[]).some((x) => x.nodeName === 'H3' && x.textContent === name))!;
const open = async (m: M, name: string) => { await press(button(m, `People: ${name}`)); await m.settle(); };
const reads = (m: M) => m.net.sent.filter((s) => s.path.startsWith('/api/project-loops/') && s.method === 'GET').map((s) => s.path);
const working = (m: M, name: string) => find(m.box, (n) => n.nodeName === 'INPUT' && n.attributes['aria-label'] === `Working: ${name} in "Look after"`)!;
const toggle = (n: Node_, checked: boolean) => act(async () => { props(n).onChange({ target: { checked }, currentTarget: { checked } }); });
const changed = (body: object, id: string) => () => new Response(JSON.stringify(body), { status: 200, headers: { 'x-change-id': id } });

test('an added loop has "People", the Build loop has none, and nothing is asked before the press', async (t) => {
  const m = await page(t);
  assert.equal(button(m, 'People: Build'), undefined);
  assert.ok(button(m, 'People: Look after'));
  assert.ok(button(m, 'People: Look around'));
  assert.equal(props(button(m, 'People: Look after'))['aria-expanded'], false);
  assert.deepEqual(reads(m), []);
  assert.equal(m.view().includes('Who is in "'), false);
});

test('a press opens the cards in that row, a second press closes them', async (t) => {
  const m = await page(t);
  await open(m, 'Look after');
  assert.deepEqual(reads(m), [CARE_PEOPLE]);
  assert.equal(props(button(m, 'People: Look after'))['aria-expanded'], true);
  const inRow = row(m, 'Look after').textContent;
  assert.ok(inRow.includes('Who is in "Look after"'));
  assert.ok(inRow.includes('Maintainer does things.'));
  assert.equal(m.view().includes('Tester does things.'), false);
  assert.ok(m.view().includes('Who is in this loop'), 'the Build loop\'s own section stays');
  assert.equal(dialogs(m.box).length, NO_DIALOG);
  await open(m, 'Look after');
  assert.equal(props(button(m, 'People: Look after'))['aria-expanded'], false);
  assert.equal(m.view().includes('Maintainer does things.'), false);
});

test('an open list is read again when the loops change, and not once it is closed', async (t) => {
  const m = await page(t);
  await open(m, 'Look after');
  m.stored.care = [person('m1', 'Caretaker')];
  await stale(m, 'loops');
  assert.ok(row(m, 'Look after').textContent.includes('Caretaker does things.'));
  await open(m, 'Look after');
  const before = reads(m).length;
  await stale(m, 'loops');
  assert.equal(reads(m).length, before);
});

test('opening another row\'s list closes the first, and so does that row\'s "Change"', async (t) => {
  const m = await page(t);
  await open(m, 'Look after');
  await open(m, 'Look around');
  assert.equal(props(button(m, 'People: Look after'))['aria-expanded'], false);
  assert.equal(m.view().includes('Maintainer does things.'), false);
  assert.ok(row(m, 'Look around').textContent.includes('Tester does things.'));
  await press(button(m, 'Change: Look around'));
  assert.equal(m.view().includes('Tester does things.'), false);
  assert.equal(props(button(m, 'People: Look around'))['aria-expanded'], false);
  await open(m, 'Look around');
  assert.equal(props(button(m, 'Change: Look around'))['aria-expanded'], false);
});

test('"Working" sends one change to that person, offers Undo, and Undo brings the old value back', async (t) => {
  const m = await page(t);
  await open(m, 'Look after');
  m.net.on('PATCH /api/people/m1', () => { m.stored.care = [person('m1', 'Maintainer', { working: false })]; return changed(m.stored.care[0], 'c1')(); });
  m.net.on('POST /api/undo/c1', () => { m.stored.care = [person('m1', 'Maintainer')]; return { ok: true }; });
  await toggle(working(m, 'Maintainer'), false);
  await m.settle();
  assert.deepEqual(posts(m).map((s) => [s.method, s.path, s.body]), [['PATCH', '/api/people/m1', { working: false }]]);
  assert.match(m.view(), /Maintainer is resting\. Nothing is lost\./);
  assert.ok(row(m, 'Look after').textContent.includes('Resting'));
  assert.equal(dialogs(m.box).length, NO_DIALOG);
  await press(byText(m.box, 'button', 'Undo'));
  await m.settle();
  assert.equal(posts(m).at(-1)!.path, '/api/undo/c1');
  assert.equal(props(working(m, 'Maintainer')).checked, true);
  assert.equal(row(m, 'Look after').textContent.includes('Resting'), false);
});

const nameBox = (m: M, value: string) => find(row(m, 'Look after'), (n) => n.nodeName === 'INPUT' && props(n).value === value)!;
async function rename(m: M, to: string) {
  await press(button(m, 'Change: Maintainer in "Look after"'));
  const input = nameBox(m, 'Maintainer');
  await type(input, to);
  await act(async () => { props(input).onBlur({ target: { value: to }, currentTarget: { value: to } }); });
  await m.settle();
}

test('"Change" on a card sends what changed and offers Undo', async (t) => {
  const m = await page(t);
  await open(m, 'Look after');
  m.net.on('PATCH /api/people/m1', () => { m.stored.care = [person('m1', 'Gardener')]; return changed(m.stored.care[0], 'c2')(); });
  m.net.on('POST /api/undo/c2', () => { m.stored.care = [person('m1', 'Maintainer')]; return { ok: true }; });
  await rename(m, 'Gardener');
  assert.deepEqual(posts(m).map((s) => [s.path, s.body]), [['/api/people/m1', { name: 'Gardener' }]]);
  assert.match(m.view(), /Changed Maintainer\./);
  assert.ok(row(m, 'Look after').textContent.includes('Gardener does things.'));
  await press(byText(m.box, 'button', 'Undo'));
  await m.settle();
  assert.ok(row(m, 'Look after').textContent.includes('Maintainer does things.'));
  assert.equal(dialogs(m.box).length, NO_DIALOG);
});

test('a refused change keeps the open form and what was typed', async (t) => {
  const m = await page(t);
  await open(m, 'Look after');
  const refused = 'That could not be saved. Nothing was changed.';
  m.net.on('PATCH /api/people/m1', () => json(400, { error: refused }));
  await rename(m, 'Gardener');
  assert.ok(m.view().includes(refused));
  assert.ok(nameBox(m, 'Gardener'), 'what was typed is still there');
  assert.ok(button(m, 'Close: Maintainer in "Look after"'), 'the form is still open');
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
  assert.ok(row(m, 'Look after').textContent.includes('Maintainer does things.'));
});

for (const [mode, shown, hidden] of [['simple', 'The people did not come.', 'people: 500'], ['advanced', 'people: 500', 'The people did not come.']] as const) {
  test(`a failed read says why in ${mode} mode, hides nothing else and can be read again`, async (t) => {
    const m = await page(t, mode);
    m.net.on(`GET ${CARE_PEOPLE}`, () => json(500, { error: 'The people did not come.', tech: 'people: 500' }));
    await open(m, 'Look after');
    const text = row(m, 'Look after').textContent;
    assert.ok(text.includes('The people cannot be read.'));
    assert.ok(text.includes(shown));
    assert.equal(text.includes(hidden), false);
    assert.equal(text.includes('Nobody is in this loop yet.'), false);
    assert.ok(button(m, 'Start: Look after'));
    assert.ok(row(m, 'Look around'));
    assert.ok(m.view().includes('Who is in this loop'));
    m.net.on(`GET ${CARE_PEOPLE}`, () => ({ people: m.stored.care, choices: { providers: [] } }));
    await press(button(m, 'Read the people again'));
    await m.settle();
    assert.ok(row(m, 'Look after').textContent.includes('Maintainer does things.'));
    assert.equal(m.view().includes('The people cannot be read.'), false);
  });
}
