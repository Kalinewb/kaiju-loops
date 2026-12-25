// A project's page: 'Change' on an added loop corrects its name, when it wakes, its people and its limits, with one Undo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { loop, button, posts, type } from './helpers/web-loop.ts';
import type { M } from './helpers/web-loop.ts';
import { choose, dialogs, find, json, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { until } from './helpers/settle.ts';
import type { LoopPerson, ProjectLoopEntry } from '../shared/loops.ts';

const URL = '/api/projects/p1/loops';
const PATCH = '/api/project-loops/loop-abc-1';
const why = { code: 'loop_stopped_owner', tech: 'stopped · by the owner', plain: 'Stopped by you.' };
const person = (template: string, count = 1, o: Partial<LoopPerson> = {}): LoopPerson => ({ id: `id-${template}`, name: template, template, count, working: true, ...o });
const entry = (id: string, name: string, o: Partial<ProjectLoopEntry> = {}): ProjectLoopEntry => ({
  id, project_id: 'p1', name, job: 'build', wakes: 'always', wakes_arg: null, state: 'stopped',
  limits: { goal: 'steady', week_share: 50, engineers_max: 2, reserve_pct: 20 }, people: [], reason: why, ...o,
});
const BUILD = entry('p1', 'Build', { state: 'running' });
const CARE = entry('loop-abc-1', 'Look after', { job: 'maintain', people: [person('engineer', 2), person('translator', 3)] });
const LOOK = entry('loop-abc-1', 'Look around', { job: 'check', wakes: 'daily', people: [person('qa-tester')] });

async function reread(m: M) {
  const { markStale } = await import('../web/src/lib/resource.ts');
  await act(async () => markStale());
  await m.settle();
}
/** The project's page over a list the test can change, as the server's answer changes. */
async function page(t: TestContext, list: ProjectLoopEntry[]) {
  const m = await loop(t, []);
  const server = { list };
  m.net.on('GET /api/loops', () => ({ loops: [{ project_id: 'p1', name: 'Notch', setup_state: 'ready', state: 'stopped', reason: why }] }));
  m.net.on(`GET ${URL}`, () => ({ loops: server.list }));
  m.net.on(`PATCH ${PATCH}`, () => new Response(JSON.stringify(server.list[0]), { status: 200, headers: { 'x-change-id': 'c1' } }));
  await reread(m);
  return { m, server };
}
/** The page with one loop and its form open. */
async function opened(t: TestContext, changed: ProjectLoopEntry) {
  const p = await page(t, [changed]);
  await press(button(p.m, `Change: ${changed.name}`));
  return p;
}
const row = (m: M, name: string) => find(m.box, (n) => n.nodeName === 'LI' && (n.all() as Node_[]).some((x) => x.nodeName === 'H3' && x.textContent === name))!;
const form = (m: M, name = 'Look after') => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === `Change ${name}`)!;
const forms = (m: M) => (m.box.all() as Node_[]).filter((n) => n.nodeName === 'FORM' && /^(Change |Add a loop$)/.test(n.attributes['aria-label'] ?? '')).map((n) => n.attributes['aria-label']);
const inputs = (f: Node_, kind: string) => (f.all() as Node_[]).filter((n) => n.nodeName === 'INPUT' && props(n).type === kind);
const nameBox = (f: Node_) => inputs(f, 'text')[0];
const engineers = (f: Node_) => inputs(f, 'number')[0];
const box = (f: Node_, template: string) => inputs(f, 'checkbox').find((n) => props(n).value === template)!;
const ticked = (f: Node_) => inputs(f, 'checkbox').filter((n) => props(n).checked).map((n) => props(n).value);
const tick = (f: Node_, template: string) => act(async () => { props(box(f, template)).onChange(); });
/** The radio of the card with this title. */
const card = (f: Node_, title: string) => inputs(find(f, (n) => n.nodeName === 'LABEL' && (n.all() as Node_[]).some((x) => x.textContent === title))!, 'radio')[0];
const chosen = (f: Node_) => inputs(f, 'radio').filter((n) => props(n).checked).map((n) => (n.parentNode as Node_).textContent);
const focused = (m: M) => (m.box.ownerDocument as any).activeElement as Node_;
const save = async (m: M) => { await press(button(m, 'Save')); await m.settle(); };
const sent = (m: M) => posts(m).map((s) => s.body);

test('an added loop has Change whether it is running, paused or stopping, and the Build loop has none', async (t) => {
  const { m } = await page(t, [
    BUILD, entry('p1x', 'Runs', { job: 'maintain', state: 'running' }), entry('b', 'Waits', { job: 'maintain' }),
    entry('c', 'Ends', { job: 'check', wakes: 'daily', state: 'stopping' }), entry('d', 'New', { job: 'maintain', state: 'setting_up' }),
  ]);
  for (const name of ['Runs', 'Waits', 'Ends', 'New']) assert.ok(button(m, `Change: ${name}`), name);
  assert.equal(button(m, 'Change: Build'), undefined);
  assert.equal((row(m, 'Build').all() as Node_[]).some((n) => n.nodeName === 'BUTTON' && n.textContent.startsWith('Change')), false);
});

test('the form holds the stored name, moment, people and limits, also for a moment the add form does not offer', async (t) => {
  const { m } = await opened(t, entry('loop-abc-1', 'Look around', {
    job: 'check', wakes: 'every_minutes', wakes_arg: 30, people: [person('security-auditor'), person('docs-writer', 1, { working: false })],
    limits: { goal: 'steady', week_share: 25, engineers_max: 2, reserve_pct: 20 },
  }));
  const f = form(m, 'Look around');
  assert.equal(props(nameBox(f)).value, 'Look around');
  assert.deepEqual(chosen(f), ['Every 30 minutesSelected', 'Stay steadySuggestedSelectedThe same amount of work every day. Never runs out before the week resets. Audits keep running.']);
  assert.ok(card(f, 'Once a day'));
  assert.deepEqual(ticked(f), ['security-auditor']);
  assert.equal(props(find(f, (n) => n.nodeName === 'SELECT')!).value, '25');
  assert.equal(engineers(f), undefined, 'a checking loop has no engineers');
  for (const s of ['When does it wake?', 'Who is in it?', 'How much may it use?']) assert.ok(f.textContent.includes(s), s);
  assert.equal(f.textContent.includes('What should it do?'), false);
});

test('a maintenance loop shows its people and its number of engineers, and no moment', async (t) => {
  const { m } = await opened(t, CARE);
  const f = form(m);
  assert.deepEqual(ticked(f).sort(), ['engineer', 'translator']);
  assert.equal(props(engineers(f)).value, '2');
  assert.equal(f.textContent.includes('When does it wake?'), false);
});

test('a new name alone sends only the name, once for two quick presses, and offers Undo', async (t) => {
  const { m } = await opened(t, CARE);
  m.net.on('POST /api/undo/c1', () => ({ ok: true }));
  await type(nameBox(form(m)), '  Keep it well ');
  const press2 = button(m, 'Save');
  await act(async () => { press2.focus(); const e = { preventDefault() {} }; props(press2).onClick(e); props(press2).onClick(e); });
  await m.settle();
  assert.deepEqual(posts(m).map((s) => [s.method, s.path, s.body]), [['PATCH', PATCH, { name: 'Keep it well' }]]);
  assert.match(m.view(), /Keep it well was changed\./);
  assert.equal(form(m), undefined);
  assert.ok(focused(m) === button(m, 'Change: Look after'), 'the keyboard is on Change');
  assert.equal(dialogs(m.box).length, 0);
  await press(button(m, 'Undo')); await m.settle();
  assert.equal(posts(m).at(-1)!.path, '/api/undo/c1');
});

test('another moment alone sends no people', async (t) => {
  const { m } = await opened(t, LOOK);
  await choose(card(form(m, 'Look around'), 'After every change'));
  await save(m);
  assert.deepEqual(sent(m), [{ wakes: 'every_change' }]);
});

test('a stored number of merges that is not offered can be changed to the offered one, or left', async (t) => {
  const eight = { ...LOOK, wakes: 'every_n_merges' as const, wakes_arg: 8 };
  const { m } = await opened(t, eight);
  let f = form(m, 'Look around');
  assert.equal(chosen(f)[0], 'After every 8 merged changesSelected');
  await choose(card(f, 'After every 5 merged changes'));
  await choose(card(f, 'After every 8 merged changes'));
  await save(m);
  assert.deepEqual(sent(m), [], 'back on the stored card there is nothing to send');
  await press(button(m, 'Change: Look around'));
  f = form(m, 'Look around');
  await choose(card(f, 'After every 5 merged changes'));
  await save(m);
  assert.deepEqual(sent(m), [{ wakes: 'every_n_merges', wakes_arg: 5 }]);
});

test('unticking one of two people sends the whole list with the other\'s count', async (t) => {
  const { m } = await opened(t, CARE);
  await tick(form(m), 'engineer');
  await save(m);
  assert.deepEqual(sent(m), [{ people: [{ template: 'translator', count: 3 }] }]);
});

test('more engineers sends the number and the whole list with the new count', async (t) => {
  const { m } = await opened(t, CARE);
  await type(engineers(form(m)), '4');
  await save(m);
  assert.equal(sent(m)[0].engineers_max, 4);
  assert.deepEqual(Object.keys(sent(m)[0]).sort(), ['engineers_max', 'people']);
  assert.deepEqual(sent(m)[0].people.sort((a: any, b: any) => a.template.localeCompare(b.template)), [{ template: 'engineer', count: 4 }, { template: 'translator', count: 3 }]);
});

test('a limit that the chosen goal hides is not sent', async (t) => {
  const { m } = await opened(t, CARE);
  const select = find(form(m), (n) => n.nodeName === 'SELECT')!;
  await act(async () => { props(select).onChange({ target: { value: '75' } }); });
  await choose(card(form(m), 'Finish fast'));
  await save(m);
  assert.deepEqual(sent(m), [{ goal: 'fast' }]);
});

test('a working person the form does not offer is sent along, and one with a job of their own is named and not sent', async (t) => {
  const { m } = await opened(t, { ...CARE, people: [
    person('engineer', 2), person('translator', 1, { working: false }), person('architect', 1), person('lead', 2),
    person('custom', 1, { id: 'x', name: 'Mara' }), person('custom', 1, { id: 'y', name: 'Sleeper', working: false }),
  ] });
  const f = form(m);
  assert.ok(f.textContent.includes('Staying in it, with a job of your own: Mara.'), f.textContent);
  assert.equal(f.textContent.includes('Sleeper'), false);
  await tick(f, 'translator');
  await save(m);
  const people = sent(m)[0].people as { template: string; count: number }[];
  assert.deepEqual(people.map((p) => `${p.template} ${p.count}`).sort(), ['architect 1', 'engineer 2', 'lead 2', 'translator 1']);
});

test('nobody ticked says so and sends nothing', async (t) => {
  const { m } = await opened(t, LOOK);
  await tick(form(m, 'Look around'), 'qa-tester');
  await save(m);
  assert.match(form(m, 'Look around').textContent, /Choose at least one person\./);
  assert.deepEqual(sent(m), []);
});

test('a loop whose only person the form does not offer can still be renamed and have its limits changed', async (t) => {
  const { m } = await opened(t, { ...CARE, people: [person('reviewer')] });
  assert.deepEqual(ticked(form(m)), ['reviewer']);
  await type(nameBox(form(m)), 'Keep it well');
  await save(m);
  assert.deepEqual(sent(m), [{ name: 'Keep it well' }]);
  await press(button(m, 'Change: Look after'));
  await type(engineers(form(m)), '4');
  await save(m);
  assert.deepEqual(sent(m).at(-1), { engineers_max: 4, people: [{ template: 'reviewer', count: 1 }] });
});

test('nobody needs to be ticked where a person with a job of their own works', async (t) => {
  const { m } = await opened(t, { ...LOOK, people: [person('qa-tester'), person('custom', 1, { name: 'Mara' })] });
  await tick(form(m, 'Look around'), 'qa-tester');
  await save(m);
  assert.deepEqual(sent(m), [{ people: [] }]);
});

test('no change sends nothing, Close sends nothing, and the keyboard goes back to Change', async (t) => {
  const { m } = await opened(t, CARE);
  await tick(form(m), 'engineer');
  await tick(form(m), 'engineer');
  await save(m);
  assert.equal(form(m), undefined);
  assert.ok(focused(m) === button(m, 'Change: Look after'), 'after Save');
  await press(button(m, 'Change: Look after'));
  await type(nameBox(form(m)), 'Other');
  await press(button(m, 'Close'));
  assert.equal(form(m), undefined);
  assert.ok(focused(m) === button(m, 'Change: Look after'), 'after Close');
  assert.deepEqual(posts(m), []);
  await press(button(m, 'Change: Look after'));
  assert.equal(props(nameBox(form(m))).value, 'Look after', 'what was closed is forgotten');
});

test('a refusal keeps the form and what was typed, and so does a new read of the loops', async (t) => {
  const { m, server } = await opened(t, CARE);
  await type(nameBox(form(m)), 'Keep it well');
  m.net.on(`PATCH ${PATCH}`, () => json(400, { error: 'That name is too long. Nothing was changed.' }));
  await save(m);
  assert.match(m.view(), /Nothing was changed\./);
  assert.equal(props(nameBox(form(m))).value, 'Keep it well');

  // Changed somewhere else meanwhile: what was not touched shows the new value and is not sent back.
  server.list = [{ ...CARE, state: 'running', limits: { ...CARE.limits, engineers_max: 5 } }];
  await reread(m);
  await until(() => props(engineers(form(m))).value === '5', 'the new number of engineers', { screen: m.box });
  assert.equal(props(nameBox(form(m))).value, 'Keep it well');
  await save(m);
  assert.deepEqual(sent(m).at(-1), { name: 'Keep it well' });
});

test('one form is open at a time, the add form included, and no dialog opens', async (t) => {
  const { m } = await page(t, [BUILD, CARE, { ...LOOK, id: 'loop-abc-2' }]);
  await press(button(m, 'Change: Look after'));
  assert.deepEqual(forms(m), ['Change Look after']);
  await press(button(m, 'Change: Look around'));
  assert.deepEqual(forms(m), ['Change Look around']);
  await press(button(m, 'Add a loop'));
  assert.deepEqual(forms(m), ['Add a loop']);
  await press(button(m, 'Change: Look after'));
  assert.deepEqual(forms(m), ['Change Look after']);
  assert.ok(button(m, 'Add a loop'));
  assert.equal(dialogs(m.box).length, 0);
});

test('when the loop is gone the form goes with its row, and does not come back by itself', async (t) => {
  const { m, server } = await opened(t, CARE);
  server.list = [BUILD];
  await reread(m);
  assert.equal(form(m), undefined);
  server.list = [BUILD, CARE];
  await reread(m);
  await until(() => button(m, 'Change: Look after'), 'the loop again', { screen: m.box });
  assert.equal(form(m), undefined);
});
