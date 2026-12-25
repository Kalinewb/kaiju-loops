// 'Change' on a sensitive area: the add form filled with what is stored, one request with only what differs, Undo, and
// where the keyboard goes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { byText, dialogs, find, json, press, props, type Node_ } from './helpers/web-harness.ts';
import { AREAS, URL, button, checks, posts, type, type M } from './helpers/web-loop.ts';

const PATCH = 'PATCH /api/areas/a1';
const recorded = (note: string, changeId: string | null) => ({ changeId, note: { code: 'x', tech: 'x', plain: note } });

const form = (m: M, name = 'Change an area') => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === name);
const nameBox = (m: M) => find(form(m)!, (n) => n.nodeName === 'INPUT')!;
const filesBox = (m: M) => find(form(m)!, (n) => n.nodeName === 'TEXTAREA')!;
const inForm = (m: M, label: string) => find(form(m)!, (n) => n.nodeName === 'BUTTON' && n.textContent.trim() === label)!;
const focused = () => (document as unknown as { activeElement: Node_ | null }).activeElement;
const heading = (m: M) => find(m.box, (n) => n.nodeName === 'H2' && n.textContent.trim() === 'Sensitive areas')!;
const open = (m: M) => press(button(m, 'Change: login and tokens'));
const save = async (m: M) => { await press(inForm(m, 'Save')); await m.settle(); };
/** The server's list changes, and a change to another area makes the screen read it again. */
async function readAgain(m: M, areas: typeof AREAS) {
  m.net.on(`GET ${URL}`, () => ({ areas }));
  const { readAgain: again } = await import('../web/src/lib/api.ts');
  await act(async () => again());
  await m.settle();
}

test('no form and no request before pressing; pressing fills the form and puts the keyboard on Name', async (t) => {
  const m = await checks(t);
  assert.equal(form(m), undefined);
  assert.deepEqual(posts(m), []);
  const change = button(m, 'Change: login and tokens');
  assert.ok(change.attributes.class?.includes('min-h-target'));
  await open(m);
  assert.equal(props(nameBox(m)).value, 'login and tokens');
  assert.equal(props(filesBox(m)).value, 'src/auth/**\nsrc/tokens.ts');
  assert.ok(inForm(m, 'Save') && inForm(m, 'Close'));
  assert.equal(focused(), nameBox(m));
  assert.deepEqual(posts(m), []);
});

test('a new name sends only the name, once however often Save is pressed', async (t) => {
  const m = await checks(t);
  let answer: (v: object) => void = () => {};
  const pending = new Promise<object>((r) => { answer = r; });
  m.net.on(PATCH, () => pending as never);
  await open(m);
  await type(nameBox(m), '  sign-in  ');
  const press1 = props(inForm(m, 'Save')).onClick;
  await act(async () => { press1({ preventDefault() {} }); press1({ preventDefault() {} }); });
  await press(inForm(m, 'Save'));
  await act(async () => { answer(recorded('Area changed.', 'cC')); });
  await m.settle();
  assert.deepEqual(posts(m), [{ method: 'PATCH', path: '/api/areas/a1', body: { name: 'sign-in' } }]);
});

test('new files send only the files, without blank lines', async (t) => {
  const m = await checks(t);
  m.net.on(PATCH, () => recorded('Area changed.', 'cC'));
  await open(m);
  await type(filesBox(m), '\n src/login/** \n\n');
  await save(m);
  assert.deepEqual(posts(m)[0].body, { globs: ['src/login/**'] });
});

test('nothing changed sends nothing and closes', async (t) => {
  const m = await checks(t);
  await open(m);
  await type(filesBox(m), 'src/auth/**\n\nsrc/tokens.ts\n');
  await save(m);
  assert.deepEqual(posts(m), []);
  assert.equal(form(m), undefined);
});

test('an empty name or no file says so and sends nothing', async (t) => {
  const m = await checks(t);
  await open(m);
  await type(nameBox(m), '  ');
  await save(m);
  assert.ok(form(m)!.textContent.includes('Give the area a name.'));
  await type(nameBox(m), 'x');
  await type(filesBox(m), '\n \n');
  await save(m);
  assert.ok(form(m)!.textContent.includes('Name at least one file or folder, one per line.'));
  assert.deepEqual(posts(m), []);
});

test('success shows the note with Undo, which takes that change back', async (t) => {
  const m = await checks(t);
  m.net.on(PATCH, () => recorded('Area changed.', 'cC'));
  m.net.on('POST /api/undo/cC', () => ({ ok: true, changeId: 'c2' }));
  await open(m);
  await type(nameBox(m), 'sign-in');
  await save(m);
  assert.equal(form(m), undefined);
  assert.ok(m.view().includes('Area changed.'));
  await press(byText(m.box, 'button', 'Undo'));
  await m.settle();
  assert.ok(m.net.sent.some((s) => s.path === '/api/undo/cC'));
});

test('no change id gives no Undo', async (t) => {
  const m = await checks(t);
  m.net.on(PATCH, () => recorded('That is saved already.', null));
  await open(m);
  await type(nameBox(m), 'sign-in');
  await save(m);
  assert.ok(m.view().includes('That is saved already.'));
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
});

test('a refusal keeps the form and the typed text', async (t) => {
  const m = await checks(t);
  const why = 'There is already an area with this name.';
  m.net.on(PATCH, () => json(409, { error: why }));
  await open(m);
  await type(nameBox(m), 'database changes');
  await save(m);
  assert.ok(m.view().includes(why));
  assert.equal(props(nameBox(m)).value, 'database changes');
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
});

test('a list read again keeps the typed text, and an untouched name is not sent back', async (t) => {
  const m = await checks(t);
  m.net.on(PATCH, () => recorded('Area changed.', 'cC'));
  await open(m);
  await type(filesBox(m), 'typed/**');
  await readAgain(m, [{ ...AREAS[0], name: 'renamed elsewhere' }, AREAS[1]]);
  assert.equal(props(filesBox(m)).value, 'typed/**');
  await save(m);
  assert.deepEqual(posts(m)[0].body, { globs: ['typed/**'] });
});

test("opening 'Add an area' closes the change form, and the other way round", async (t) => {
  const m = await checks(t);
  await open(m);
  await press(button(m, 'Add an area'));
  assert.equal(form(m), undefined);
  assert.ok(form(m, 'Add an area'));
  await open(m);
  assert.equal(form(m, 'Add an area'), undefined);
  assert.ok(form(m));
  assert.ok(button(m, 'Add an area'));
});

test('a form closed while its save is on the way leaves the next form open', async (t) => {
  const m = await checks(t);
  let answer: (v: object) => void = () => {};
  const pending = new Promise<object>((r) => { answer = r; });
  m.net.on(PATCH, () => pending as never);
  await open(m);
  await type(nameBox(m), 'sign-in');
  await press(inForm(m, 'Save'));
  await press(button(m, 'Add an area'));
  await act(async () => { answer(recorded('Area changed.', 'cC')); });
  await m.settle();
  assert.ok(form(m, 'Add an area'));
});

test('the keyboard goes back to Change after Save and after Close', async (t) => {
  const m = await checks(t);
  m.net.on(PATCH, () => recorded('Area changed.', 'cC'));
  await open(m);
  await press(inForm(m, 'Close'));
  assert.equal(focused(), button(m, 'Change: login and tokens'));
  await open(m);
  await type(nameBox(m), 'sign-in');
  await save(m);
  assert.equal(focused(), button(m, 'Change: login and tokens'));
});

test('an area that goes away closes its form and the keyboard goes to the heading', async (t) => {
  const m = await checks(t);
  await open(m);
  await readAgain(m, [AREAS[1]]);
  assert.equal(form(m), undefined);
  assert.equal(focused(), heading(m));
  assert.equal(heading(m).attributes.tabindex, '-1');
});

test('no dialog, and in Simple mode no file pattern outside the form', async (t) => {
  const m = await checks(t);
  assert.equal(/src\/|db\//.test(m.view()), false);
  await open(m);
  assert.equal(dialogs(m.box).length, 0);
  assert.equal(/src\/|db\//.test(m.view().replace(form(m)!.textContent, '')), false);
});
