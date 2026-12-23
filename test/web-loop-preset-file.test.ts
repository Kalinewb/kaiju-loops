// A preset as a file on the Loop page: "Import a preset file" reads the chosen file in the browser and sends it once,
// with Undo; a refusal or an unreadable file is said where the keyboard goes; each own preset can be saved as a file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { PRESET_FILE_MAX } from '../shared/preset-file.ts';

const { LoopScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const PRESETS = [
  { id: 'a b/1', name: 'Night crew', line: '', people: 'Engineer', usedBy: [] as string[] },
  { id: 'p?2', name: 'Day crew', line: '', people: 'Engineer', usedBy: ['Notch'] },
];
const imported = { id: 'new', left: 0, changeId: 'c1', note: { code: 'preset_imported', tech: 't', plain: 'Preset imported.' } };
const TEXT = '{"vibmngr_preset":1,"name":"Crew é","line":"","people":[{"template":"engineer","count":1}]}';

async function loop(t: TestContext) {
  const router = createMemoryRouter([{ path: '/projects/:project/loop', element: createElement(Fragment, null, createElement(LoopScreen), createElement(ToastHost)) }], { initialEntries: ['/projects/p1/loop'] });
  let show: () => void = () => {};
  const { useState } = await import('react');
  function Later() { const [on, set] = useState(false); show = () => set(true); return on ? createElement(RouterProvider, { router }) : null; }
  const m = await mount(t, () => createElement(Later));
  m.net.on('GET /api/presets', () => ({ presets: PRESETS }));
  await act(async () => show());
  await m.settle();
  return m;
}
type M = Awaited<ReturnType<typeof loop>>;

const all = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
const section = (m: M) => all(m.box, 'SECTION').find((s) => all(s, 'H2').some((h) => h.textContent === 'Your own presets'))!;
const control = (m: M) => byText(section(m), 'button', 'Import a preset file')!;
const chooser = (m: M) => find(section(m), (n) => n.nodeName === 'INPUT' && props(n).type === 'file')!;
const alert = (m: M) => find(section(m), (n) => n.attributes.role === 'alert');
const focused = (m: M) => (m.box.ownerDocument as any).activeElement as Node_;
const posts = (m: M) => m.net.sent.filter((s) => s.method === 'POST' && s.path === '/api/presets/import');
const reads = (m: M) => m.net.sent.filter((s) => s.method === 'GET' && s.path === '/api/presets').length;

/** Chooses a file the way the browser does, and answers what the chooser's value was left as. */
async function pick(m: M, file: unknown) {
  const target = { files: [file], value: 'C:\\fakepath\\crew.json' };
  await act(async () => { props(chooser(m)).onChange({ target }); });
  return target.value;
}

test('choosing a file sends one POST with its text, shows the note with Undo, and Undo posts the change id', async (t) => {
  const m = await loop(t);
  m.net.on('POST /api/presets/import', () => json(201, imported));
  m.net.on('POST /api/undo/c1', () => ({ ok: true }));
  const before = reads(m);
  await pick(m, new File([TEXT], 'crew.json'));
  await m.settle();
  assert.equal(posts(m).length, 1);
  assert.deepEqual(posts(m)[0].body, { file: TEXT });
  assert.ok(m.view().includes('Preset imported.'));
  assert.ok(reads(m) > before, 'the list is read again');
  await press(byText(m.box, 'button', 'Undo'));
  await m.settle();
  assert.ok(m.net.sent.some((s) => s.method === 'POST' && s.path === '/api/undo/c1'));
});

test('a refusal shows its words in the focused alert, and the same file can be chosen and sent again', async (t) => {
  const m = await loop(t);
  const why = 'That is not a preset file.';
  m.net.on('POST /api/presets/import', () => json(400, { error: why }));
  const file = new File(['nonsense'], 'crew.json');
  for (const times of [1, 2]) {
    control(m).focus();
    assert.equal(await pick(m, file), '', 'the chooser is emptied, so the same file is noticed again');
    await m.settle();
    assert.equal(posts(m).length, times);
    assert.equal(alert(m)!.textContent, why);
    assert.ok(focused(m) === alert(m), 'the keyboard is on the refusal');
  }
});

test('a file far over the limit is not sent whole', async (t) => {
  const m = await loop(t);
  m.net.on('POST /api/presets/import', () => json(400, { error: 'Too long.' }));
  for (const [i, c] of ['x', '€', '😀'].entries()) {
    await pick(m, new File(['\uFEFF', c.repeat(PRESET_FILE_MAX * 10)], 'big.json'));
    await m.settle();
    assert.equal(posts(m)[i].body.file.length, PRESET_FILE_MAX + 1, c);
  }
});

test('a second choice while the first is being sent sends nothing', async (t) => {
  const m = await loop(t);
  let answer: () => void = () => {};
  m.net.on('POST /api/presets/import', () => new Promise<Response>((done) => { answer = () => done(json(201, imported)); }) as unknown as Response);
  await act(async () => {
    const choose = props(chooser(m)).onChange;
    choose({ target: { files: [new File([TEXT], 'a.json')], value: 'a' } });
    choose({ target: { files: [new File([TEXT], 'b.json')], value: 'b' } });
  });
  await pick(m, new File([TEXT], 'c.json'));
  await act(async () => answer());
  await m.settle();
  assert.equal(posts(m).length, 1);
});

test('a file that cannot be read says so and sends nothing', async (t) => {
  const m = await loop(t);
  await pick(m, { slice: () => ({ text: () => Promise.reject(new Error('NotReadableError')) }) });
  await m.settle();
  assert.ok(alert(m)!.textContent.startsWith('That file could not be read. Choose it again, or choose another.'));
  assert.ok(focused(m) === alert(m), 'the keyboard is on the line');
  assert.equal(posts(m).length, 0);
});

test('every own preset, also one in use, has a link to its file with its name in the accessible name', async (t) => {
  const m = await loop(t);
  const rows = all(section(m), 'LI');
  assert.equal(rows.length, 2);
  for (const [i, path] of ['/api/presets/a%20b%2F1/file', '/api/presets/p%3F2/file'].entries()) {
    const link = byText(rows[i], 'a', 'Save as a file')!;
    assert.equal(link.attributes.href, path);
    assert.ok('download' in link.attributes);
    assert.ok(link.attributes['aria-label'].includes(PRESETS[i].name));
    assert.ok(link.attributes.class.split(' ').includes('min-h-target'));
  }
});

test('the control is reached with the keyboard, opens the file chooser, and no dialog is ever on the page', async (t) => {
  const m = await loop(t);
  assert.equal(control(m).attributes.tabindex, undefined, 'a button in the Tab order');
  assert.ok(control(m).attributes.class.split(' ').includes('min-h-target'));
  let opened = 0;
  (chooser(m) as unknown as { click: () => void }).click = () => { opened++; };
  await press(control(m));
  assert.equal(opened, 1);
  assert.equal(dialogs(m.box).length, 0);
  m.net.on('POST /api/presets/import', () => json(201, imported));
  await pick(m, new File([TEXT], 'crew.json'));
  await m.settle();
  assert.equal(dialogs(m.box).length, 0);
});
