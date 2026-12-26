// The Lessons page: the active lessons with Change and Turn off, those turned off folded away, "Add a lesson", Undo, a
// refused text that stays in the box, and the empty state.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopLessonsScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const URL = '/api/projects/p1/lessons';
const lesson = (id: string, text: string, more: object = {}) => ({ id, text, active: true, everyProject: false, sent: true, ...more });
const LESSONS = [
  lesson('l1', 'Keep changes small.'),
  lesson('l2', 'Say why.', { everyProject: true }),
  lesson('l3', 'An old habit.', { sent: false }),
  lesson('l4', 'Never mind this.', { active: false, sent: false }),
];
const recorded = (note: string, changeId: string | null = 'c1') => ({ changeId, note: { code: 'x', plain: note, tech: note } });

async function page(t: TestContext, mode: 'simple' | 'advanced', lessons: ReturnType<typeof lesson>[] = LESSONS) {
  let show: (on: boolean) => void = () => {};
  const router = createMemoryRouter([{ path: '/loop/:project/lessons', element: createElement(Fragment, null, createElement(LoopLessonsScreen), createElement(ToastHost)) }], { initialEntries: ['/loop/p1/lessons'] });
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const m = await mount(t, () => createElement(Later));
  m.net.on('GET /api/loops', () => ({ loops: [{ project_id: 'p1', name: 'App', setup_state: 'ready', machine: null }] }));
  m.net.on(`GET ${URL}`, () => ({ lessons }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'all' }); show(true); });
  await m.settle();
  return m;
}
type M = Awaited<ReturnType<typeof page>>;

const button = (m: M, label: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && (n.attributes['aria-label'] === label || n.textContent.trim() === label))!;
const form = (m: M, name: string) => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === name);
const box = (m: M, name: string) => find(form(m, name)!, (n) => n.nodeName === 'TEXTAREA')!;
const type = (n: Node_, value: string) => act(async () => { props(n).onChange({ target: { value }, currentTarget: { value } }); });
const posts = (m: M) => m.net.sent.filter((s) => s.method !== 'GET');
const items = (m: M, label: string) => {
  const list = find(m.box, (n) => n.nodeName === 'UL' && n.attributes['aria-label'] === label);
  return list ? (list.childNodes as Node_[]).map((n) => n.textContent) : [];
};

for (const mode of ['simple', 'advanced'] as const) {
  test(`the page says what a lesson does and lists the active and the turned-off ones (${mode})`, async (t) => {
    const m = await page(t, mode);
    assert.ok(m.view().includes('A lesson is told to the engineers and the reviewer before every task'));
    const [first, every, old, ...more] = items(m, 'Lessons');
    assert.deepEqual(more, []);
    assert.match(first!, /^Keep changes small\.ChangeTurn off$/);
    assert.match(every!, /For every project, so a change to it counts everywhere\./);
    assert.match(old!, /only the newest 10 go along/);
    assert.equal(first!.includes('newest 10'), false);
    const fold = find(m.box, (n) => n.nodeName === 'DETAILS')!;
    assert.equal(fold.attributes.open, undefined, 'folded away');
    assert.match(find(fold, (n) => n.nodeName === 'SUMMARY')!.textContent, /Turned off 1/);
    assert.deepEqual(items(m, 'Lessons turned off'), ['Never mind this.Turn on']);
    for (const name of ['Add a lesson', 'Change: Say why.', 'Turn off: Say why.', 'Turn on: Never mind this.']) {
      assert.ok(button(m, name).attributes.class!.split(' ').includes('min-h-target'), name);
    }
  });

  test(`Turn off and Turn on act at once with no dialog and offer Undo (${mode})`, async (t) => {
    const m = await page(t, mode);
    m.net.on('PATCH /api/lessons/l1', () => recorded('Lesson turned off.'));
    m.net.on('PATCH /api/lessons/l4', () => recorded('Lesson turned on.', 'c2'));
    m.net.on('POST /api/undo/c1', () => ({ ok: true, changeId: 'c3' }));
    await press(button(m, 'Turn off: Keep changes small.'));
    await m.settle();
    assert.equal(dialogs(m.box).length, 0);
    assert.deepEqual(posts(m)[0], { method: 'PATCH', path: '/api/lessons/l1', body: { active: false } });
    assert.ok(m.view().includes('Lesson turned off.'));
    await press(byText(m.box, 'button', 'Undo'));
    await m.settle();
    assert.ok(posts(m).some((s) => s.path === '/api/undo/c1'));
    await press(button(m, 'Turn on: Never mind this.'));
    await m.settle();
    assert.deepEqual(posts(m).at(-1), { method: 'PATCH', path: '/api/lessons/l4', body: { active: true } });
    assert.ok(m.view().includes('Lesson turned on.'));
  });

  test(`a refused save keeps the text in the box and says why; a saved one closes the form (${mode})`, async (t) => {
    const m = await page(t, mode);
    const why = 'A lesson can have at most 300 characters. Make it shorter. Nothing was changed.';
    m.net.on(`POST ${URL}`, () => json(400, { error: why, tech: why }));
    await press(button(m, 'Add a lesson'));
    await type(box(m, 'Add a lesson'), 'too long, says the server');
    await press(button(m, 'Add this lesson'));
    await m.settle();
    assert.ok(m.view().includes(why));
    assert.equal(props(box(m, 'Add a lesson')).value, 'too long, says the server');
    assert.equal(byText(m.box, 'button', 'Undo'), undefined);

    m.net.on(`POST ${URL}`, () => recorded('Lesson added.'));
    await press(button(m, 'Add this lesson'));
    await m.settle();
    assert.deepEqual(posts(m).at(-1), { method: 'POST', path: URL, body: { text: 'too long, says the server' } });
    assert.equal(form(m, 'Add a lesson'), undefined);
    assert.ok(m.view().includes('Lesson added.'));
    assert.ok(byText(m.box, 'button', 'Undo'));
  });

  test(`Change starts from the lesson's text and sends only a changed one (${mode})`, async (t) => {
    const m = await page(t, mode);
    await press(button(m, 'Change: Say why.'));
    assert.equal(props(box(m, 'Change a lesson')).value, 'Say why.');
    await press(button(m, 'Save'));
    await m.settle();
    assert.equal(form(m, 'Change a lesson'), undefined);
    assert.deepEqual(posts(m), []);
    m.net.on('PATCH /api/lessons/l2', () => recorded('Lesson changed.'));
    await press(button(m, 'Change: Say why.'));
    await type(box(m, 'Change a lesson'), 'Say why, briefly.');
    await press(button(m, 'Save'));
    await m.settle();
    assert.deepEqual(posts(m), [{ method: 'PATCH', path: '/api/lessons/l2', body: { text: 'Say why, briefly.' } }]);
    assert.ok(m.view().includes('Lesson changed.'));
  });

  test(`with no lessons it says so and still offers Add a lesson (${mode})`, async (t) => {
    const m = await page(t, mode, []);
    assert.ok(m.view().includes('No lessons yet.'));
    assert.ok(button(m, 'Add a lesson'));
    assert.equal(find(m.box, (n) => n.nodeName === 'DETAILS'), undefined);
  });
}
