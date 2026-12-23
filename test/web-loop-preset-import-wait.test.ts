// "Import a preset file" while the server has not answered: a line says the file is being read, the control is off but
// keeps the keyboard, and a second file is not sent. After the answer, a note or a refusal, it is as it was.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const LINE = 'Reading the file…';
const imported = { id: 'new', left: 0, changeId: 'c1', note: { code: 'preset_imported', tech: 't', plain: 'Preset imported.' } };

async function loop(t: TestContext) {
  const router = createMemoryRouter([{ path: '/projects/:project/loop', element: createElement(Fragment, null, createElement(LoopScreen), createElement(ToastHost)) }], { initialEntries: ['/projects/p1/loop'] });
  let show: () => void = () => {};
  const { useState } = await import('react');
  function Later() { const [on, set] = useState(false); show = () => set(true); return on ? createElement(RouterProvider, { router }) : null; }
  const m = await mount(t, () => createElement(Later));
  m.net.on('GET /api/presets', () => ({ presets: [] }));
  await act(async () => show());
  await m.settle();
  return m;
}
type M = Awaited<ReturnType<typeof loop>>;

const control = (m: M) => byText(m.box, 'button', 'Import a preset file')!;
const chooser = (m: M) => find(m.box, (n) => n.nodeName === 'INPUT' && props(n).type === 'file')!;
const status = (m: M) => find(m.box, (n) => n.attributes.role === 'status' && n.textContent === LINE);
const focused = (m: M) => (m.box.ownerDocument as any).activeElement as Node_;
const posts = (m: M) => m.net.sent.filter((s) => s.method === 'POST' && s.path === '/api/presets/import');
// The settler never returns while an answer is held back, so a short fixed turn is waited instead.
const turn = () => act(async () => { await new Promise((done) => setTimeout(done, 30)); });
const pick = (m: M, name: string) => act(async () => { props(chooser(m)).onChange({ target: { files: [new File(['{}'], name)], value: name } }); });

for (const [what, answerWith, after] of [
  ['an import', () => json(201, imported), 'Preset imported.'],
  ['a refusal', () => json(400, { error: 'That is not a preset file.' }), 'That is not a preset file.'],
] as const) {
  test(`while the answer is out the line is shown and the control is off; after ${what} both are as before`, async (t) => {
    const m = await loop(t);
    let answer: () => void = () => {};
    m.net.on('POST /api/presets/import', () => new Promise<Response>((done) => { answer = () => done(answerWith()); }) as unknown as Response);
    let opened = 0;
    (chooser(m) as unknown as { click: () => void }).click = () => { opened++; };
    assert.ok(!status(m));
    control(m).focus();

    await pick(m, 'a.json');
    await turn();
    assert.ok(status(m), 'the line is shown');
    assert.equal(control(m).attributes['aria-disabled'], 'true');
    assert.equal(control(m).attributes['aria-describedby'], status(m)!.attributes.id, 'the line is why it is off');
    assert.ok(focused(m) === control(m), 'the keyboard stays where it is');
    await press(control(m));
    assert.equal(opened, 0, 'no chooser while the first file is being read');
    await pick(m, 'b.json');
    await turn();
    assert.equal(posts(m).length, 1, 'no second request');

    await act(async () => answer());
    await m.settle();
    assert.ok(!status(m), 'the line is gone');
    assert.ok(m.view().includes(after));
    assert.equal(control(m).attributes['aria-disabled'], undefined);
    assert.equal(control(m).attributes['aria-describedby'], undefined);
    await press(control(m));
    assert.equal(opened, 1, 'the control works again');
    await pick(m, 'c.json');
    await turn();
    assert.equal(posts(m).length, 2);
    await act(async () => answer());
    await m.settle();
  });
}
