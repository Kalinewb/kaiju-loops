// Sensitive areas on the Loop page: chips in the given order, Remove and Add with Undo, a refusal keeps the form.
import test from 'node:test';
import assert from 'node:assert/strict';
import { byText, dialogs, find, json, press, props } from './helpers/web-harness.ts';
import { AREAS, URL, button, fillForm, checks, posts } from './helpers/web-loop.ts';

const SENTENCE = 'A change is raised one level when it touches a sensitive area.';
const recorded = (note: string, changeId: string | null) => ({ changeId, note: { code: 'x', tech: 'x', plain: note } });


test('the chips show in the given order under the sentence, with plain names only', async (t) => {
  const m = await checks(t);
  const v = m.view();
  const at = AREAS.map((a) => v.indexOf(a.name));
  assert.ok(v.includes(SENTENCE) && v.indexOf(SENTENCE) < at[0] && at[0] < at[1], 'in order');
  assert.ok(v.includes('Add an area'));
  assert.equal(v.includes('src/auth'), false);
  assert.equal(v.includes('a1'), false);
  const remove = button(m, 'Remove: login and tokens');
  assert.ok(remove && remove.attributes.class?.includes('min-h-target'));
});

test('Remove sends DELETE at once with no dialog and offers Undo', async (t) => {
  const m = await checks(t);
  m.net.on('DELETE /api/areas/a1', () => recorded('Area removed.', 'cA'));
  m.net.on('POST /api/undo/cA', () => ({ ok: true, changeId: 'c2' }));
  await press(button(m, 'Remove: login and tokens'));
  await m.settle();
  assert.equal(dialogs(m.box).length, 0);
  assert.deepEqual(posts(m)[0], { method: 'DELETE', path: '/api/areas/a1', body: undefined });
  assert.ok(m.view().includes('Area removed.'));
  await press(byText(m.box, 'button', 'Undo'));
  await m.settle();
  assert.ok(m.net.sent.some((s) => s.path === '/api/undo/cA'));
});

test('a Remove that records nothing offers no Undo', async (t) => {
  const m = await checks(t);
  m.net.on('DELETE /api/areas/a2', () => recorded('Nothing was changed.', null));
  await press(button(m, 'Remove: database changes'));
  await m.settle();
  assert.ok(m.view().includes('Nothing was changed.'));
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
});

test("'Add this area' posts the name and the lines as a list, blank lines dropped, and offers Undo", async (t) => {
  const m = await checks(t);
  m.net.on(`POST ${URL}`, () => recorded('Area added.', 'cN'));
  await fillForm(m, 'deploy scripts', 'deploy/**\n\n  ops/release.sh  \n');
  await press(button(m, 'Add this area'));
  await m.settle();
  assert.deepEqual(posts(m)[0], { method: 'POST', path: URL, body: { name: 'deploy scripts', globs: ['deploy/**', 'ops/release.sh'] } });
  assert.ok(m.view().includes('Area added.'));
  assert.ok(byText(m.box, 'button', 'Undo'));
  assert.equal(button(m, 'Add this area'), undefined, 'the form closes');
});

test('a refusal keeps the form with what was typed and shows the server words', async (t) => {
  const m = await checks(t);
  const why = 'That is not a path VibMngr can use. Nothing was changed.';
  m.net.on(`POST ${URL}`, () => json(400, { error: why }));
  await fillForm(m, 'deploy scripts', 'deploy/**');
  await press(button(m, 'Add this area'));
  await m.settle();
  assert.ok(m.view().includes(why));
  assert.ok(button(m, 'Add this area'), 'form stays');
  assert.ok(find(m.box, (n) => n.nodeName === 'INPUT' && props(n).value === 'deploy scripts'));
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
});

test('an empty list says so and still offers Add an area', async (t) => {
  const m = await checks(t, []);
  assert.ok(m.view().includes('No sensitive areas yet.'));
  assert.ok(button(m, 'Add an area'));
});
