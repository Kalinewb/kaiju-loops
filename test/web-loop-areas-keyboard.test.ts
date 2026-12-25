// Sensitive areas and the keyboard: where it goes when an area is added or removed, and that Remove asks the server once.
// The fake page does not take the keyboard off a button that is switched off, as a browser does: `dropped` does that here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { byText, find, json, press, props, type Node_ } from './helpers/web-harness.ts';
import { AREAS, URL, button, fillForm, checks, posts, type M } from './helpers/web-loop.ts';

const ADD = 'POST /api/projects/p1/areas';
const recorded = (note: string, changeId: string | null) => ({ changeId, note: { code: 'x', tech: 'x', plain: note } });
const THREE = [...AREAS, { id: 'a3', name: 'payments', globs: ['pay/**'] }];

const page = () => document as unknown as { activeElement: Node_ | null; body: Node_ };
const focused = () => page().activeElement;
const dropped = () => { page().activeElement = page().body; };
const form = (m: M) => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === 'Add an area');
const inForm = (m: M, label: string) => find(form(m)!, (n) => n.nodeName === 'BUTTON' && n.textContent.trim() === label)!;
const nameBox = (m: M) => find(form(m)!, (n) => n.nodeName === 'INPUT')!;
const heading = (m: M) => find(m.box, (n) => n.nodeName === 'H2' && n.textContent.trim() === 'Sensitive areas')!;
const change = (m: M, a: { name: string }) => button(m, `Change: ${a.name}`);
const removeOf = (m: M, a: { name: string }) => button(m, `Remove: ${a.name}`);
const isOff = (n: Node_) => Boolean(props(n).disabled);

/** A request that is answered when the test says so. */
function held(m: M, key: string) {
  let answer: (v: object) => void = () => {};
  const pending = new Promise<object>((r) => { answer = r; });
  m.net.on(key, () => pending as never);
  return async (v: object) => { await act(async () => answer(v)); await m.settle(); };
}
/** A server whose list loses an area when it is removed, and gets it back on Undo. */
function server(m: M, areas: typeof AREAS) {
  let list = areas;
  m.net.on(`GET ${URL}`, () => ({ areas: list }));
  for (const a of areas) {
    m.net.on(`DELETE /api/areas/${a.id}`, () => { list = list.filter((x) => x.id !== a.id); return recorded('Area removed.', `c-${a.id}`); });
    m.net.on(`POST /api/undo/c-${a.id}`, () => { list = areas; return { ok: true, changeId: 'u' }; });
  }
}
/** Presses Remove the way the keyboard would: the switched-off button loses the keyboard before any answer is in. */
async function removeByKey(m: M, a: { name: string }) {
  const n = removeOf(m, a);
  await act(async () => { n.focus(); props(n).onClick({ currentTarget: n }); dropped(); });
  await m.settle();
}

test("'Add an area' puts the keyboard on Name, and Close puts it back on the button", async (t) => {
  const m = await checks(t);
  await press(button(m, 'Add an area'));
  assert.equal(focused(), nameBox(m));
  await press(inForm(m, 'Close'));
  assert.equal(form(m), undefined);
  assert.equal(focused(), button(m, 'Add an area'));
});

test("an accepted add puts the keyboard on 'Add an area'", async (t) => {
  const m = await checks(t);
  const answer = held(m, ADD);
  await fillForm(m, 'payments', 'pay/**');
  await press(inForm(m, 'Add this area'));
  dropped();
  await answer(recorded('Area added.', 'cA'));
  assert.equal(form(m), undefined);
  assert.equal(focused(), button(m, 'Add an area'));
});

test('a refused add keeps the form and does not move the keyboard', async (t) => {
  const m = await checks(t);
  m.net.on(ADD, () => json(409, { error: 'There is already an area with this name.' }));
  await fillForm(m, 'database changes', 'db/**');
  const at = nameBox(m);
  at.focus();
  await act(async () => { props(inForm(m, 'Add this area')).onClick({ preventDefault() {} }); });
  await m.settle();
  assert.ok(form(m));
  assert.equal(focused(), at);
});

test('a keyboard that moved on while the add was on its way stays there', async (t) => {
  const m = await checks(t);
  const answer = held(m, ADD);
  await fillForm(m, 'payments', 'pay/**');
  await press(inForm(m, 'Add this area'));
  const elsewhere = change(m, AREAS[1]);
  elsewhere.focus();
  await answer(recorded('Area added.', 'cA'));
  assert.equal(form(m), undefined);
  assert.equal(focused(), elsewhere);
});

test('three presses on Remove send one DELETE, also between the answer and the new list', async (t) => {
  const m = await checks(t);
  let answer: (v: object) => void = () => {};
  const pending = new Promise<object>((r) => { answer = r; });
  m.net.on('DELETE /api/areas/a1', () => pending as never);
  const first = props(removeOf(m, AREAS[0])).onClick;
  const event = { currentTarget: removeOf(m, AREAS[0]) };
  await act(async () => { first(event); first(event); });
  assert.equal(isOff(removeOf(m, AREAS[0])), true);
  await press(removeOf(m, AREAS[0]));
  let read: (v: object) => void = () => {};
  const list = new Promise<object>((r) => { read = r; });
  m.net.on(`GET ${URL}`, () => list as never);
  // The answer is in and the list is still being read, so the page is not quiet yet.
  await act(async () => { answer(recorded('Area removed.', 'cR')); await new Promise((r) => setTimeout(r, 50)); });
  assert.equal(isOff(removeOf(m, AREAS[0])), true);
  await press(removeOf(m, AREAS[0]));
  await act(async () => read({ areas: [AREAS[1]] }));
  await m.settle();
  assert.deepEqual(posts(m).map((p) => `${p.method} ${p.path}`), ['DELETE /api/areas/a1']);
  assert.equal(removeOf(m, AREAS[0]), undefined);
});

for (const [what, reply] of [['a refused removal', () => json(409, { error: 'That area cannot be removed now.' })], ['a removal that recorded nothing', () => recorded('That is removed already.', null)]] as const) {
  test(`after ${what}, Remove works again and has the keyboard`, async (t) => {
    const m = await checks(t);
    m.net.on('DELETE /api/areas/a1', reply);
    await removeByKey(m, AREAS[0]);
    assert.equal(isOff(removeOf(m, AREAS[0])), false);
    assert.equal(focused(), removeOf(m, AREAS[0]));
    await removeByKey(m, AREAS[0]);
    assert.equal(posts(m).length, 2);
  });

  test(`after ${what}, a keyboard that moved on stays there`, async (t) => {
    const m = await checks(t);
    const answer = held(m, 'DELETE /api/areas/a1');
    await press(removeOf(m, AREAS[0]));
    const elsewhere = change(m, AREAS[1]);
    elsewhere.focus();
    await answer(reply());
    assert.equal(focused(), elsewhere);
  });
}

for (const [what, areas, gone, next] of [
  ['the first of two areas puts the keyboard on Change of the other', AREAS, 0, 1],
  ['the last in the list puts it on Change of the one before', THREE, 2, 1],
  ['one in the middle puts it on Change of the next', THREE, 1, 2],
] as const) {
  test(`removing ${what}`, async (t) => {
    const m = await checks(t, [...areas]);
    server(m, [...areas]);
    await removeByKey(m, areas[gone]);
    assert.equal(removeOf(m, areas[gone]), undefined);
    assert.equal(focused(), change(m, areas[next]));
  });
}

test('removing the only area puts the keyboard on the heading', async (t) => {
  const m = await checks(t, [AREAS[0]]);
  server(m, [AREAS[0]]);
  await removeByKey(m, AREAS[0]);
  assert.ok(m.view().includes('No sensitive areas yet.'));
  assert.equal(focused(), heading(m));
});

test('Undo of a removal brings the area back with a Remove that works', async (t) => {
  const m = await checks(t);
  server(m, AREAS);
  await removeByKey(m, AREAS[0]);
  await press(byText(m.box, 'button', 'Undo'));
  await m.settle();
  assert.equal(isOff(removeOf(m, AREAS[0])), false);
  await removeByKey(m, AREAS[0]);
  assert.equal(posts(m).filter((p) => p.method === 'DELETE').length, 2);
  assert.equal(removeOf(m, AREAS[0]), undefined);
});

for (const [what, areas] of [['a neighbour', AREAS], ['the heading', [AREAS[0]]]] as const) {
  test(`removing an area whose change form is open leaves the keyboard on ${what}`, async (t) => {
    const m = await checks(t, [...areas]);
    server(m, [...areas]);
    await press(change(m, areas[0]));
    await removeByKey(m, areas[0]);
    assert.equal(find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === 'Change an area'), undefined);
    assert.equal(focused(), areas[1] ? change(m, areas[1]) : heading(m));
  });
}
