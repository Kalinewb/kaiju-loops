// "Your own presets" on the Loop page: saving sends one POST with Undo, an empty name is said at the field, a refusal
// keeps what was typed, the list names its people and who uses it, Remove offers Undo, and a failed read can be checked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopTeamScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const PRESETS = [
  { id: 'a b/1', name: 'Night crew', line: 'Quiet fixes.', people: 'Lead, 2 engineers', usedBy: [] as string[] },
  { id: 'p2', name: 'Day crew', line: '', people: 'Engineer', usedBy: ['Notch'] },
];
const saved = { id: 'new', changeId: 'c1', note: { code: 'preset_saved', tech: 't', plain: 'Preset saved.' } };

async function loop(t: TestContext, o: { presets?: () => Response | object; waiting?: boolean } = {}) {
  const router = createMemoryRouter([{ path: '/loop/:project/team', element: createElement(Fragment, null, createElement(LoopTeamScreen), createElement(ToastHost)) }], { initialEntries: ['/loop/p1/team'] });
  let show: () => void = () => {};
  const { useState } = await import('react');
  function Later() { const [on, set] = useState(false); show = () => set(true); return on ? createElement(RouterProvider, { router }) : null; }
  const m = await mount(t, () => createElement(Later));
  m.net.on('GET /api/presets', o.presets ?? (() => ({ presets: PRESETS })));
  await act(async () => show());
  if (!o.waiting) await m.settle(); // a read that never answers never settles
  return m;
}
type M = Awaited<ReturnType<typeof loop>>;

const all = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
const section = (m: M) => all(m.box, 'SECTION').find((s) => all(s, 'H2').some((h) => h.textContent === 'Your own presets'))!;
const opener = (m: M) => byText(section(m), 'button', 'Save this setup as my preset');
const form = (m: M) => all(section(m), 'FORM')[0];
const input = (m: M, label: string) => {
  const id = find(form(m), (n) => n.nodeName === 'LABEL' && n.textContent === label)!.attributes.for;
  return find(form(m), (n) => n.attributes.id === id)!;
};
const type = (m: M, label: string, value: string) => act(async () => { props(input(m, label)).onChange({ target: { value } }); });
const focused = (m: M) => (m.box.ownerDocument as any).activeElement as Node_;
const posts = (m: M) => m.net.sent.filter((s) => s.method === 'POST' && s.path === '/api/projects/p1/presets');
const open = async (m: M) => { await press(opener(m)); };
const save = async (m: M) => { await press(byText(form(m), 'button', 'Save preset')); await m.settle(); };

test('saving sends one POST with name and line, shows the note with Undo, and Undo posts the change id', async (t) => {
  const m = await loop(t);
  let answer: () => void = () => {};
  m.net.on('POST /api/projects/p1/presets', () => new Promise<Response>((done) => { answer = () => done(json(201, saved)); }) as unknown as Response);
  m.net.on('POST /api/undo/c1', () => ({ ok: true }));
  await open(m);
  assert.ok(focused(m) === input(m, 'Name'), 'the keyboard is on the name');
  for (const words of ['What you call this team.', 'One line shown under the name.', 'Keeps who is working in this loop and how many. What you changed on a person, the goal and the pace stay with this loop.']) {
    assert.ok(form(m).textContent.includes(words), words);
  }
  await type(m, 'Name', '  Mine ');
  await type(m, 'What it is for', 'Small fixes.');
  const button = byText(form(m), 'button', 'Save preset')!;
  await act(async () => { props(button).onClick({ preventDefault() {} }); props(button).onClick({ preventDefault() {} }); });
  await act(async () => answer());
  await m.settle();
  assert.equal(posts(m).length, 1);
  assert.deepEqual(posts(m)[0].body, { name: 'Mine', line: 'Small fixes.' });
  assert.ok(m.view().includes('Preset saved.'));
  assert.equal(form(m), undefined);
  assert.ok(focused(m) === opener(m), 'the keyboard is back on the button');
  await press(byText(m.box, 'button', 'Undo'));
  await m.settle();
  assert.ok(m.net.sent.some((s) => s.method === 'POST' && s.path === '/api/undo/c1'));
});

test('with no line typed only the name is sent', async (t) => {
  const m = await loop(t);
  m.net.on('POST /api/projects/p1/presets', () => saved);
  await open(m);
  await type(m, 'Name', 'Mine');
  await save(m);
  assert.deepEqual(posts(m)[0].body, { name: 'Mine' });
});

test('an empty name sends nothing and says why at the field', async (t) => {
  const m = await loop(t);
  await open(m);
  await type(m, 'Name', '   ');
  await save(m);
  assert.equal(posts(m).length, 0);
  const field = input(m, 'Name');
  assert.equal(field.attributes['aria-invalid'], 'true');
  const note = find(form(m), (n) => n.attributes.id === field.attributes['aria-describedby'])!;
  assert.equal(note.textContent, 'Fill this in.');
});

test('a refusal shows its words in the focused alert and the typed text stays', async (t) => {
  const m = await loop(t);
  const why = 'There is already a preset with this name.';
  m.net.on('POST /api/projects/p1/presets', () => json(409, { error: why }));
  await open(m);
  await type(m, 'Name', 'Night crew');
  await type(m, 'What it is for', 'Again.');
  await save(m);
  const alert = find(form(m), (n) => n.attributes.role === 'alert')!;
  assert.equal(alert.textContent, why);
  assert.ok(focused(m) === alert, 'the keyboard is on the refusal');
  assert.equal(props(input(m, 'Name')).value, 'Night crew');
  assert.equal(props(input(m, 'What it is for')).value, 'Again.');
});

test('the list shows name, line and people, and a used one names its project and has no Remove', async (t) => {
  const m = await loop(t);
  const [free, used] = all(section(m), 'LI');
  for (const words of ['Night crew', 'Quiet fixes.', 'People: Lead, 2 engineers']) assert.ok(free.textContent.includes(words), words);
  assert.equal(free.textContent.includes('Used by'), false);
  assert.ok(used.textContent.includes('Used by Notch.'));
  assert.equal(all(used, 'BUTTON').length, 0);
  assert.equal(all(free, 'BUTTON')[0].attributes['aria-label'], 'Remove preset Night crew');
});

test('with none saved it says "None yet."', async (t) => {
  const m = await loop(t, { presets: () => ({ presets: [] }) });
  assert.ok(section(m).textContent.includes('None yet.'));
});

test('while the list is read it says so', async (t) => {
  let give: (r: Response) => void = () => {};
  const m = await loop(t, { waiting: true, presets: () => new Promise<Response>((done) => { give = done; }) as unknown as Response });
  assert.ok(section(m).textContent.includes('Loading your presets'));
  await act(async () => give(json(200, { presets: [] }))); // else the read's time limit keeps the file running
});

test('Remove sends one DELETE with the id encoded, offers Undo, and the keyboard is on the heading', async (t) => {
  const m = await loop(t);
  const path = '/api/presets/a%20b%2F1';
  m.net.on(`DELETE ${path}`, () => ({ changeId: 'c9', note: { code: 'preset_removed', tech: 't', plain: 'Preset removed.' } }));
  await press(byText(section(m), 'button', 'Remove'));
  await m.settle();
  assert.equal(m.net.sent.filter((s) => s.method === 'DELETE' && s.path === path).length, 1);
  assert.ok(m.view().includes('Preset removed.'));
  assert.ok(byText(m.box, 'button', 'Undo'));
  assert.ok(focused(m) === all(section(m), 'H2')[0], 'the keyboard is on the heading');
});

test('a failed read shows the line, and Check again reads again', async (t) => {
  let fail = true;
  const m = await loop(t, { presets: () => (fail ? json(500, { error: 'no' }) : { presets: [] }) });
  assert.ok(section(m).textContent.includes('Your presets cannot be read.'));
  assert.equal(find(section(m), (n) => n.attributes.role === 'alert' || n.attributes.role === 'status'), undefined);
  fail = false;
  await press(byText(section(m), 'button', 'Check again'));
  await m.settle();
  assert.ok(section(m).textContent.includes('None yet.'));
});

test('Cancel closes the form with the keyboard back on the button, and no dialog is ever on the page', async (t) => {
  const m = await loop(t);
  await open(m);
  assert.equal(dialogs(m.box).length, 0);
  await press(byText(form(m), 'button', 'Cancel'));
  assert.equal(form(m), undefined);
  assert.ok(focused(m) === opener(m), 'the keyboard is back on the button');
  assert.equal(posts(m).length, 0);
  assert.equal(dialogs(m.box).length, 0);
});
