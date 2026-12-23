// 'Add a loop' offers for each job only the people who have something to do in it, and sends nobody from the other list.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { loop, button, posts } from './helpers/web-loop.ts';
import type { M } from './helpers/web-loop.ts';
import { choose, find, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { PERSON_TEMPLATES } from '../shared/presets.ts';

const URL = '/api/projects/p1/loops';
const SENTENCE = 'Testers and auditors look around at a moment you choose. Add a loop that looks around for them.';
const why = { code: 'loop_stopped_owner', tech: 'stopped · by the owner', plain: 'Stopped by you.' };
const may = (id: string) => PERSON_TEMPLATES[id].may;
const CODE = Object.keys(PERSON_TEMPLATES).filter((id) => may(id) === 'code');
/** The list of a checking loop as it was before this file: no code rights, and none of the project's own people. */
const LOOKERS = Object.keys(PERSON_TEMPLATES).filter((id) => may(id) !== 'code' && !['reviewer', 'lead', 'product-manager', 'custom'].includes(id));

async function page(t: TestContext) {
  const m = await loop(t);
  m.net.on('GET /api/loops', () => ({ loops: [{ project_id: 'p1', name: 'Notch', setup_state: 'ready', state: 'stopped', reason: why }] }));
  m.net.on(`GET ${URL}`, () => ({ loops: [] }));
  m.net.on(`POST ${URL}`, () => ({ id: 'n' }));
  const { markStale } = await import('../web/src/lib/resource.ts');
  await act(async () => markStale());
  await m.settle();
  await press(button(m, 'Add a loop'));
  return m;
}
const form = (m: M) => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === 'Add a loop')!;
const radio = (m: M, value: string) => find(form(m), (n) => n.nodeName === 'INPUT' && props(n).value === value)!;
const boxes = (m: M) => (form(m).all() as Node_[]).filter((n) => n.nodeName === 'INPUT' && props(n).type === 'checkbox');
const offered = (m: M) => boxes(m).map((n) => props(n).value as string);
const ticked = (m: M) => boxes(m).filter((n) => props(n).checked).map((n) => props(n).value as string);
const tick = (m: M, id: string) => act(async () => { props(boxes(m).find((n) => props(n).value === id)!).onChange(); });
/** From the first question to 'Who is in it?'. */
async function toPeople(m: M, job: 'maintain' | 'check') {
  await choose(radio(m, job));
  await press(button(m, 'Next'));
  if (job === 'check') await press(button(m, 'Next'));
}
async function add(m: M) {
  await press(button(m, 'Next'));
  await press(button(m, 'Add'));
  await m.settle();
}
const sent = (m: M) => posts(m).map((s) => (s.body as { job: string; people: { template: string }[] }));
const names = (m: M) => sent(m)[0].people.map((p) => p.template);

test('keeping the app healthy offers exactly the people who may change code, and says where testers belong', async (t) => {
  const m = await page(t);
  await toPeople(m, 'maintain');
  assert.deepEqual(offered(m), CODE);
  assert.deepEqual(ticked(m), ['engineer']);
  const text = form(m).textContent;
  assert.ok(text.indexOf(SENTENCE) > text.indexOf(PERSON_TEMPLATES[CODE.at(-1)!].job_line), 'the sentence is under the list');
});

test('looking around offers the same people as before, none with code rights, and no sentence', async (t) => {
  const m = await page(t);
  await toPeople(m, 'check');
  assert.deepEqual(offered(m), LOOKERS);
  assert.equal(offered(m).some((id) => may(id) === 'code'), false);
  assert.equal(form(m).textContent.includes(SENTENCE), false);
});

for (const [from, to] of [['maintain', 'check'], ['check', 'maintain']] as const) {
  test(`somebody ticked for '${from}' is not sent when '${to}' is chosen and added`, async (t) => {
    const m = await page(t);
    await toPeople(m, from);
    const extra = offered(m).find((id) => !ticked(m).includes(id))!;
    await tick(m, extra);
    for (let back = from === 'check' ? 2 : 1; back > 0; back--) await press(button(m, 'Back'));
    await toPeople(m, to);
    await add(m);
    assert.equal(sent(m)[0].job, to);
    assert.equal(names(m).includes(extra), false);
    assert.deepEqual(names(m), [to === 'maintain' ? 'engineer' : 'qa-tester']);
  });
}

for (const [job, list] of [['maintain', CODE], ['check', LOOKERS]] as const) {
  test(`with everybody ticked, the request for '${job}' names only people from its own list`, async (t) => {
    const m = await page(t);
    await toPeople(m, job);
    for (const id of offered(m)) if (!ticked(m).includes(id)) await tick(m, id);
    await add(m);
    assert.deepEqual(names(m).sort(), [...list].sort());
  });
}
