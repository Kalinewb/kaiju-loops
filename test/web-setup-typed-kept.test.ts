// Text typed in a setting stays in its box when the save fails, marked as not saved, and is sent again only by Next,
// Finish or Enter. A choice goes back to the stored one, as before.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { SettingsChange } from '../shared/setup-schema.ts';
import { words } from '../shared/words.ts';

const { Wizard } = await import('../web/src/setup/Wizard.tsx');
const { SettingsForm } = await import('../web/src/setup/SettingsForm.tsx');
const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

type Mode = 'simple' | 'advanced';
type View = 'guided' | 'all';
const REASON = { error: 'That folder has no code in it.', tech: 'repo_url: not a git repository' };
const NOTE = words('setting_not_saved');
const ADDRESS = 'Where is the code?';

async function draw(t: TestContext, mode: Mode, view: View, element: () => ReturnType<typeof createElement>, serve?: (m: Mounted) => void) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? element() : null; }
  await act(async () => setMe(null));
  const m = await mount(t, () => createElement(Later), { me: null });
  serve?.(m);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: view }); show(true); });
  await m.settle();
  return m;
}

/** "Add a project" on the real screen, with a server that refuses the first `refusals` saves. */
async function addProject(t: TestContext, mode: Mode, view: View, refusals = Infinity) {
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let left = refusals;
  const m = await draw(t, mode, view, () => createElement(RouterProvider, { router }), (m) => {
    m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [{ value: 'm1', label: 'This laptop' }] } }));
    m.net.on('POST /api/projects', (body) => (left-- > 0 ? json(400, REASON) : { id: 'p1', values: body }));
  });
  return Object.assign(m, { posted: () => m.net.sent.filter((r) => r.method === 'POST' && r.path === '/api/projects').map((r) => r.body) });
}

/** A form on its own, with the answers and the stored values in the test's hands. */
async function form(t: TestContext, view: View, answer: (c: SettingsChange) => unknown, stored: Record<string, unknown> = {}) {
  const sent: SettingsChange[] = [];
  let done = 0;
  let values = stored;
  let redraw = () => {};
  const onChange = (change: SettingsChange) => { sent.push(change); return answer(change); };
  const Host = () => {
    const [, set] = useState(0);
    redraw = () => set((n) => n + 1);
    const given = { kind: 'project' as const, values, choices: { machines: [{ value: 'm1', label: 'This laptop' }] }, onChange };
    return view === 'guided' ? createElement(Wizard, { ...given, onDone: () => { done++; } }) : createElement(SettingsForm, given);
  };
  const m = await draw(t, 'simple', view, () => createElement(Host));
  return Object.assign(m, { sent, done: () => done, store: async (next: Record<string, unknown>) => { values = next; await act(async () => redraw()); } });
}

function control(m: Mounted, label = ADDRESS): Node_ {
  const l = find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent === label && 'for' in n.attributes);
  const c = l && find(m.box, (n) => n.attributes.id === l.attributes.for);
  assert.ok(c, `no control named "${label}"`);
  return c;
}
const shown = (m: Mounted, label = ADDRESS) => props(control(m, label)).value;
const note = (m: Mounted, label = ADDRESS) => {
  const id = control(m, label).attributes['aria-describedby'];
  return find(m.box, (n) => n.attributes.id === id)!.textContent as string;
};
const marked = (m: Mounted, label = ADDRESS) => note(m, label).startsWith(NOTE.plain);
const type = async (m: Mounted, value: string, label = ADDRESS) => { const c = control(m, label); await act(async () => props(c).onChange({ target: { value }, currentTarget: c })); };
const blur = async (m: Mounted, label = ADDRESS) => { const c = control(m, label); await act(async () => props(c).onBlur({ target: c })); await m.settle(); };
const submit = async (m: Mounted) => { const f = find(m.box, (n) => n.nodeName === 'FORM')!; await act(async () => props(f).onSubmit({ preventDefault() {} })); await m.settle(); };
/** Enter in a box. In the guided steps a browser then presses Next, before the screen is drawn again. */
const enter = async (m: Mounted, view: View, label = ADDRESS) => {
  const c = control(m, label);
  await act(async () => {
    props(c).onKeyDown({ key: 'Enter' });
    if (view === 'guided') props(find(m.box, (n) => n.nodeName === 'FORM')).onSubmit({ preventDefault() {} });
  });
  await m.settle();
};
const alerts = (m: Mounted) => (m.box.all() as Node_[]).filter((n) => n.attributes.role === 'alert').map((n) => n.textContent);

function later() {
  let resolve!: (ok: unknown) => void;
  const promise = new Promise((yes) => { resolve = yes; });
  return { promise, answer: (ok: unknown) => act(async () => resolve(ok)) };
}

test('the two wordings of the note', () => {
  assert.equal(NOTE.tech, 'not saved: the box holds typed text, the stored value is unchanged');
  assert.equal(NOTE.plain, 'This is not saved. What you typed is still here, so you can change it or try again.');
});

test('Add a project: a refused address stays in its box, marked in the wording of the mode, with one alert', async (t) => {
  for (const view of ['guided', 'all'] as const) {
    for (const [mode, says, other] of [['simple', NOTE.plain, NOTE.tech], ['advanced', `${NOTE.tech}.`, NOTE.plain]] as const) {
      const m = await addProject(t, mode, view);
      await type(m, '/srv/thing');
      await blur(m);
      assert.equal(shown(m), '/srv/thing', `${view} ${mode}`);
      assert.ok(note(m).startsWith(`${says} The web address`), note(m));
      assert.ok(!note(m).includes(other));
      assert.equal(alerts(m).length, 1, `${view} ${mode}: ${alerts(m).join('|')}`);
      assert.ok(alerts(m)[0]!.includes(mode === 'simple' ? REASON.error : REASON.tech), alerts(m)[0]);
    }
  }
});

test('leaving the box again sends nothing; Next sends the same text once more, and moves on when it is accepted', async (t) => {
  const m = await addProject(t, 'simple', 'guided', 1);
  await type(m, '/srv/thing');
  await blur(m);
  await blur(m);
  assert.equal(m.posted().length, 1);
  await submit(m);
  assert.deepEqual(m.posted(), [{ repo_url: '/srv/thing' }, { repo_url: '/srv/thing' }]);
  assert.match(m.view(), /Step 2 of 4/);
  await press(byText(m.box, 'button', 'Back'));
  assert.equal(shown(m), '/srv/thing');
  assert.ok(!marked(m), note(m));
});

test('Next sends text that was not saved once per press, and stays while it is refused', async (t) => {
  for (const answer of [() => false, () => Promise.resolve(false), () => Promise.reject(new Error('offline'))]) {
    const m = await form(t, 'guided', answer);
    await type(m, '/srv/thing');
    await submit(m);
    assert.equal(m.sent.length, 1);
    await submit(m);
    assert.deepEqual(m.sent, [{ repo_url: '/srv/thing' }, { repo_url: '/srv/thing' }]);
    await enter(m, 'guided');
    assert.equal(m.sent.length, 3, 'Enter in a box of the guided steps is one press too');
    assert.match(m.view(), /Step 1 of 4/);
    assert.equal(shown(m), '/srv/thing');
    assert.ok(marked(m));
    assert.doesNotMatch(m.view(), /Fill this in\./);
  }
});

test('a press on Next does not leave the box first, so it cannot send the same text twice', async (t) => {
  const m = await form(t, 'guided', () => Promise.resolve(false));
  let held = false;
  await act(async () => props(byText(m.box, 'button', 'Next')).onMouseDown({ preventDefault() { held = true; } }));
  assert.ok(held);
});

test('page with all settings: leaving and submitting send nothing, Enter in the box sends it once more', async (t) => {
  const m = await form(t, 'all', () => Promise.resolve(false));
  await type(m, '/srv/thing');
  await blur(m);
  await blur(m);
  await submit(m);
  assert.equal(m.sent.length, 1);
  await enter(m, 'all');
  assert.deepEqual(m.sent, [{ repo_url: '/srv/thing' }, { repo_url: '/srv/thing' }]);
  assert.ok(marked(m));
});

test('Back does not send it again, and the box still holds it on return', async (t) => {
  const m = await form(t, 'guided', () => Promise.resolve(false), { repo_url: '/srv/thing', name: 'Thing' });
  await submit(m);
  await type(m, 'Other', 'Name');
  await blur(m, 'Name');
  await press(byText(m.box, 'button', 'Back'));
  assert.equal(m.sent.length, 1);
  // The first press tells of the failure nobody was told of, the second goes on.
  await submit(m);
  await submit(m);
  assert.equal(shown(m, 'Name'), 'Other');
  assert.ok(marked(m, 'Name'));
});

test('typing takes the note away', async (t) => {
  const m = await form(t, 'all', () => false);
  await type(m, '/srv/thing');
  await blur(m);
  assert.ok(marked(m));
  await type(m, '/srv/thin');
  assert.ok(!marked(m), note(m));
  assert.equal(shown(m), '/srv/thin');
});

test('text typed while the save was on its way stays when that save fails, with no note', async (t) => {
  const slow = later();
  const m = await form(t, 'all', () => slow.promise);
  await type(m, '/srv/thing');
  await blur(m);
  await type(m, '/srv/newer');
  await slow.answer(false);
  assert.equal(shown(m), '/srv/newer');
  assert.ok(!marked(m), note(m));
});

test('an older save that fails after a newer one was sent keeps nothing', async (t) => {
  const first = later(), second = later();
  const saves = [first.promise, second.promise];
  const m = await form(t, 'all', () => saves.shift());
  await type(m, '/srv/old'); await blur(m);
  await type(m, '/srv/new'); await blur(m);
  await first.answer(false);
  assert.equal(shown(m), '/srv/new');
  assert.ok(!marked(m), note(m));
  await second.answer(false);
  assert.equal(shown(m), '/srv/new');
  assert.ok(marked(m));
});

test('when the stored value moves, the box shows it, with no note', async (t) => {
  const m = await form(t, 'all', () => false, { repo_url: '/srv/old' });
  await type(m, '/srv/thing');
  await blur(m);
  // The same record read again, or written out with its defaults, has not moved.
  await m.store({ repo_url: '/srv/old', main_branch: 'main' });
  assert.equal(shown(m), '/srv/thing');
  await m.store({ repo_url: '/srv/elsewhere' });
  assert.equal(shown(m), '/srv/elsewhere');
  assert.ok(!marked(m), note(m));
  await m.store({ repo_url: '/srv/old' });
  assert.equal(shown(m), '/srv/old', 'what was kept is gone for good');
});

test('Finish on the last step sends the text once more, and finishes only when it is accepted', async (t) => {
  const answers = [false, false, true];
  const m = await form(t, 'guided', () => Promise.resolve(answers.shift()), { repo_url: '/srv/thing', name: 'Thing', machine_id: 'm1', stage: 'prototype' });
  for (let step = 1; step < 4; step++) await submit(m);
  await press(byText(m.box, 'button', 'More settings'));
  await type(m, 'docs/', 'Files only you may change');
  await blur(m, 'Files only you may change');
  await submit(m);
  assert.equal(m.sent.length, 2);
  assert.equal(m.done(), 0);
  await submit(m);
  assert.deepEqual(m.sent, Array(3).fill({ owner_only_paths: ['docs/'] }));
  assert.equal(m.done(), 1);
});

test('a save that arrived but whose answer was lost leaves no note', async (t) => {
  const slow = later();
  const m = await form(t, 'all', () => slow.promise, { repo_url: '/srv/old' });
  await type(m, '/srv/thing');
  await blur(m);
  await m.store({ repo_url: '/srv/thing' });
  await slow.answer(false);
  assert.equal(shown(m), '/srv/thing');
  assert.ok(!marked(m), note(m));
});

test('a refused choice goes back to the stored one, without the note', async (t) => {
  const m = await form(t, 'all', () => false, { stage: 'prototype', machine_id: null });
  const radio = (value: string) => find(m.box, (n) => n.nodeName === 'INPUT' && props(n).type === 'radio' && props(n).value === value);
  await choose(radio('maintained'));
  await type(m, 'm1', 'Runs on');
  assert.equal(props(radio('prototype')).checked, true);
  assert.equal(shown(m, 'Runs on'), '');
  assert.equal(m.sent.length, 2);
  assert.ok(!m.view().includes(NOTE.plain));
});

test('a refused field behind "More settings" stays in sight, also while it is corrected', async (t) => {
  const LIST = 'Files only you may change';
  const m = await form(t, 'guided', () => false, { repo_url: '/srv/thing', name: 'Thing', machine_id: 'm1', stage: 'prototype' });
  for (let step = 1; step < 4; step++) await submit(m);
  await press(byText(m.box, 'button', 'More settings'));
  // A list is kept as it was typed, blank lines and spaces too.
  await type(m, 'docs/\n\n AGENTS.md ', LIST);
  await blur(m, LIST);
  assert.equal(byText(m.box, 'button', 'Fewer settings'), undefined);
  // Another step and back: that "More settings" was open is not remembered, the text that was not saved is.
  await press(byText(m.box, 'button', 'Back'));
  await submit(m);
  await submit(m);
  assert.match(m.view(), /Step 4 of 4/);
  assert.equal(shown(m, LIST), 'docs/\n\n AGENTS.md ');
  assert.ok(marked(m, LIST));
  await type(m, 'docs/', LIST);
  assert.equal(shown(m, LIST), 'docs/', 'the box does not fold away under the person');
});
