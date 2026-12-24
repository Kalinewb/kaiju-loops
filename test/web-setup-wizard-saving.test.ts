// The wizard does not move on or finish while a save is still on its way, and says so when a save did not go through.
// One test or more for every way a step can be left: Next, Back, Finish, a change by hand, and each kind of answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { Choices, SettingsChange } from '../shared/setup-schema.ts';

const { Wizard } = await import('../web/src/setup/Wizard.tsx');

const CHOICES: Choices = { machines: [{ value: 'm1', label: 'This laptop' }], providers: [], presets: [] };
/** A project whose every step is filled in, so a test can start at any step. */
const STORED = { repo_url: '/srv/thing', name: 'Thing', machine_id: 'm1', stage: 'prototype' };

interface Options { values?: Record<string, unknown>; answer?: (c: SettingsChange) => unknown; onDone?: () => unknown }
interface Screen extends Mounted { sent: SettingsChange[]; done: () => number; leave: () => Promise<void> }

// The small helper of test/web-setup-form.test.ts, for the wizard of a project only. `leave` takes the wizard away.
async function screen(t: TestContext, opts: Options = {}): Promise<Screen> {
  const sent: SettingsChange[] = [];
  let done = 0;
  let leave = () => {};
  const values = opts.values ?? {};
  const onChange = (change: SettingsChange) => { sent.push(change); return opts.answer?.(change); };
  const onDone = () => { done++; return opts.onDone?.(); };
  const Host = () => {
    const [gone, setGone] = useState(false);
    leave = () => setGone(true);
    return gone ? null : createElement(Wizard, { kind: 'project', values, choices: CHOICES, onChange, onDone });
  };
  const { setMe } = await import('../web/src/lib/me.ts');
  // An earlier screen of the same test is still drawn: it hears of the reset here, inside act, and not from mount.
  await act(async () => setMe(null));
  const m = await mount(t, () => createElement(Host), { me: null });
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }));
  return Object.assign(m, { sent, done: () => done, leave: () => act(async () => leave()) });
}

function control(box: Node_, label: string): Node_ {
  const l = find(box, (n) => n.nodeName === 'LABEL' && n.textContent === label && 'for' in n.attributes);
  const c = l && find(box, (n) => n.attributes.id === l.attributes.for);
  assert.ok(c, `no control named "${label}"`);
  return c;
}
const shown = (m: Screen, label: string) => props(control(m.box, label)).value;
/** Changes a box or a list without leaving it. */
const type = async (m: Screen, label: string, value: string) => { const c = control(m.box, label); await act(async () => props(c).onChange({ target: { value }, currentTarget: c })); };
const blur = async (m: Screen, label: string) => { const c = control(m.box, label); await act(async () => props(c).onBlur({ target: c })); };
const fill = async (m: Screen, label: string, value: string) => { await type(m, label, value); await blur(m, label); };
const stage = (m: Screen, value: string) => find(m.box, (n) => n.nodeName === 'INPUT' && props(n).type === 'radio' && props(n).value === value);
const chosen = (m: Screen) => ['prototype', 'development', 'maintained'].filter((v) => props(stage(m, v)).checked);
const next = async (m: Screen) => { const f = find(m.box, (n) => n.nodeName === 'FORM'); await act(async () => props(f).onSubmit({ preventDefault() {} })); };
const back = (m: Screen) => press(byText(m.box, 'button', 'Back'));
const at = (m: Screen) => Number(/Step (\d+) of 4/.exec(m.view())?.[1]);
const heading = (m: Screen) => find(m.box, (n) => n.nodeName === 'H2')!.textContent;
const refusal = (m: Screen) => find(m.box, (n) => n.attributes.role === 'alert' && /That could not be saved\./.test(n.textContent))?.textContent;
const disabled = (m: Screen, label: string) => 'disabled' in byText(m.box, 'button', label)!.attributes;

/** Goes on to a step of a project that is filled in already. Nothing is sent on the way. */
async function goTo(m: Screen, step: number) { while (at(m) < step) await next(m); assert.equal(at(m), step); }

/** An answer the test gives when it wants to. */
function later() {
  let resolve!: (ok: unknown) => void, reject!: (e: Error) => void;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, answer: (ok: unknown) => act(async () => resolve(ok)), fail: () => act(async () => reject(new Error('offline'))) };
}

test('Finish waits for a save that is still on its way, then finishes once', async (t) => {
  const slow = later();
  const m = await screen(t, { values: STORED, answer: () => slow.promise });
  await goTo(m, 4);
  await choose(stage(m, 'maintained'));
  assert.equal(disabled(m, 'Finish') || disabled(m, 'Back'), false, 'nothing waits until Finish is pressed');
  await next(m);
  assert.equal(m.done(), 0, 'the save has not been answered');
  assert.ok(disabled(m, 'Finish') && disabled(m, 'Back'), 'both buttons wait');
  assert.match(m.view(), /Saving…/, 'the wait says what it is');
  await next(m);
  assert.equal(m.done(), 0, 'pressing again does not finish either');
  await slow.answer(true);
  assert.equal(m.done(), 1);
  assert.equal(refusal(m), undefined);
  assert.doesNotMatch(m.view(), /Saving…/);
});

test('Next waits for a slow save, then moves on one step', async (t) => {
  const slow = later();
  const m = await screen(t, { answer: () => slow.promise });
  await type(m, 'Where is the code?', '/srv/thing');
  await next(m);
  assert.deepEqual(m.sent, [{ repo_url: '/srv/thing' }], 'what is typed is sent first');
  assert.equal(at(m), 1);
  assert.ok(disabled(m, 'Next') && disabled(m, 'Back'));
  await next(m);
  await slow.answer(true);
  assert.equal(at(m), 2);
  assert.equal(disabled(m, 'Next') || disabled(m, 'Back'), false);
});

test('every save going through moves on as before, and finishes once', async (t) => {
  for (const answer of [() => undefined, () => true, () => Promise.resolve(true), () => Promise.resolve()]) {
    const m = await screen(t, { answer });
    await fill(m, 'Where is the code?', '/srv/thing'); await next(m);
    await type(m, 'Name', 'Thing'); await next(m);
    await type(m, 'Runs on', 'm1'); await next(m);
    assert.equal(at(m), 4);
    await choose(stage(m, 'maintained')); await next(m);
    assert.equal(m.done(), 1);
    assert.equal(refusal(m), undefined);
    assert.deepEqual(m.sent, [{ repo_url: '/srv/thing' }, { name: 'Thing' }, { machine_id: 'm1' }, { stage: 'maintained' }]);
  }
});

test('a save refused or rejected late on the last step keeps setup open and says so', async (t) => {
  for (const how of ['refused', 'rejected']) {
    const slow = later();
    const m = await screen(t, { values: STORED, answer: () => slow.promise });
    await goTo(m, 4);
    const title = heading(m);
    await choose(stage(m, 'maintained'));
    await next(m);
    await (how === 'refused' ? slow.answer(false) : slow.fail());
    assert.equal(m.done(), 0, how);
    assert.equal(heading(m), title, how);
    assert.deepEqual(chosen(m), ['prototype'], `${how}: the stored value is shown again`);
    assert.equal(refusal(m), 'That could not be saved. Check the connection, make the change again and press Finish.', how);
    assert.equal(disabled(m, 'Finish') || disabled(m, 'Back'), false, how);
    await m.settle();
    assert.ok(refusal(m), `${how}: it stays`);
    assert.equal(m.done(), 0, how);
  }
});

test('a save refused or rejected late on the first step does not let Next move on', async (t) => {
  for (const how of ['refused', 'rejected']) {
    const slow = later();
    const m = await screen(t, { answer: () => slow.promise });
    await fill(m, 'Where is the code?', '/srv/thing');
    await next(m);
    await (how === 'refused' ? slow.answer(false) : slow.fail());
    assert.equal(at(m), 1, how);
    assert.match(refusal(m) ?? '', /press Next\.$/, how);
    assert.equal(shown(m, 'Where is the code?'), '/srv/thing', `${how}: what was typed is still there`);
  }
});

test('typed text refused at once by the save that Next makes: the words show and stay', async (t) => {
  const m = await screen(t, { answer: () => false });
  await type(m, 'Where is the code?', '/srv/thing');
  await next(m);
  assert.deepEqual(m.sent, [{ repo_url: '/srv/thing' }]);
  assert.equal(at(m), 1);
  assert.ok(refusal(m), 'the words are there');
  assert.doesNotMatch(m.view(), /Fill this in\./, 'it was filled in');
  await m.settle();
  assert.ok(refusal(m), 'and they stay');
  // The text is still in its box, so the next press sends it once more.
  await next(m);
  assert.deepEqual(m.sent, [{ repo_url: '/srv/thing' }, { repo_url: '/srv/thing' }]);
  assert.equal(at(m), 1);
  assert.ok(refusal(m), 'and that save failed too');
  assert.doesNotMatch(m.view(), /Fill this in\./);
});

test('a save that failed before Next was pressed is told when it is pressed, once', async (t) => {
  for (const answer of [() => false, () => Promise.resolve(false), () => Promise.reject(new Error('offline'))]) {
    const m = await screen(t, { values: STORED, answer });
    await goTo(m, 4);
    await choose(stage(m, 'maintained'));
    assert.equal(refusal(m), undefined);
    await next(m);
    assert.equal(m.done(), 0);
    assert.ok(refusal(m));
    await next(m);
    assert.equal(refusal(m), undefined, 'pressing again takes the words away');
    assert.equal(m.done(), 1, 'what is shown is what is stored, so it may finish');
  }
});

test('the words about a failed save go when the person types, chooses, leaves a changed box or goes back', async (t) => {
  let fails = true;
  const answer = () => !fails;
  const refusedAt = async (step: number, change: (m: Screen) => Promise<unknown>) => {
    fails = true;
    const m = await screen(t, { values: STORED, answer });
    await goTo(m, step);
    await change(m); await next(m);
    assert.ok(refusal(m));
    fails = false;
    return m;
  };
  const typed = await refusedAt(2, (m) => type(m, 'Name', 'Other'));
  await blur(typed, 'Name');
  assert.ok(refusal(typed), 'leaving a box that was not changed says nothing new');
  await type(typed, 'Name', 'Another');
  assert.equal(refusal(typed), undefined);
  await next(typed);
  assert.equal(at(typed), 3, 'the second try is saved');

  const radio = await refusedAt(4, (m) => choose(stage(m, 'maintained')));
  await choose(stage(radio, 'maintained'));
  assert.equal(refusal(radio), undefined);
  await next(radio);
  assert.equal(radio.done(), 1);

  const left = await refusedAt(4, (m) => choose(stage(m, 'maintained')));
  await back(left);
  assert.equal(at(left), 3);
  assert.equal(refusal(left), undefined);

  // Text typed while Next waited is still in its box when the refusal arrives.
  const slow = later();
  const answers = [slow.promise, true];
  const box = await screen(t, { values: STORED, answer: () => answers.shift() });
  await goTo(box, 2);
  await type(box, 'Name', 'Other'); await next(box);
  await type(box, 'Name', 'Another');
  await slow.answer(false);
  assert.ok(refusal(box));
  assert.equal(shown(box, 'Name'), 'Another');
  await blur(box, 'Name');
  assert.equal(refusal(box), undefined);
});

test('Back during the wait of Next or Finish: the answer never moves the person on', async (t) => {
  for (const step of [2, 4]) {
    for (const ok of [true, false]) {
      const slow = later();
      const m = await screen(t, { values: STORED, answer: () => slow.promise });
      await goTo(m, step);
      await (step === 2 ? type(m, 'Name', 'Other') : choose(stage(m, 'maintained')));
      await next(m);
      assert.ok(disabled(m, 'Back'), 'a browser does not let it be pressed');
      // A press that was on its way before the button was drawn as waiting: Back wins.
      await back(m);
      assert.equal(at(m), step - 1);
      await slow.answer(ok);
      await m.settle();
      assert.equal(at(m), step - 1, `step ${step}, ${ok}`);
      assert.equal(m.done(), 0);
      assert.equal(!!refusal(m), !ok, 'a failure is still told');
      assert.equal(disabled(m, 'Next'), false);
    }
  }
});

test('Back during a slow save, with Next not pressed, goes back at once and stays there', async (t) => {
  for (const step of [2, 4]) {
    for (const ok of [true, false]) {
      const slow = later();
      const m = await screen(t, { values: STORED, answer: () => slow.promise });
      await goTo(m, step);
      // Text that is still being typed is sent by Back itself.
      await (step === 2 ? type(m, 'Name', 'Other') : choose(stage(m, 'maintained')));
      await back(m);
      assert.equal(m.sent.length, 1);
      assert.equal(at(m), step - 1);
      await slow.answer(ok);
      assert.equal(at(m), step - 1);
      assert.equal(m.done(), 0);
      await next(m);
      assert.equal(!!refusal(m), !ok, 'a failure nobody was told of is told by the next press');
      assert.equal(at(m), ok ? step : step - 1);
    }
  }
});

test('a change made during the wait keeps the person on the step, with nothing lost', async (t) => {
  const slow = later();
  const answers = [slow.promise, true];
  const m = await screen(t, { values: STORED, answer: () => answers.shift() });
  await goTo(m, 2);
  await type(m, 'Name', 'Other');
  await next(m);
  await type(m, 'Name', 'Other thing');
  await slow.answer(true);
  assert.equal(at(m), 2);
  assert.equal(shown(m, 'Name'), 'Other thing');
  assert.equal(disabled(m, 'Next'), false);
  await next(m);
  assert.equal(at(m), 3);
  assert.deepEqual(m.sent, [{ name: 'Other' }, { name: 'Other thing' }]);

  // On the last step, a second choice has a save of its own, and Finish waits for that one too.
  const first = later(), second = later();
  const saves = [first.promise, second.promise];
  const l = await screen(t, { values: STORED, answer: () => saves.shift() });
  await goTo(l, 4);
  await choose(stage(l, 'maintained'));
  await next(l);
  await choose(stage(l, 'development'));
  await first.answer(true);
  assert.equal(l.done(), 0, 'the second save is still on its way');
  await next(l);
  assert.equal(l.done(), 0);
  await second.answer(true);
  assert.equal(l.done(), 1);
});

test('Next waits for every save, and one failure among them is enough to stay', async (t) => {
  const first = later(), second = later();
  const saves = [first.promise, second.promise];
  const m = await screen(t, { values: STORED, answer: () => saves.shift() });
  await fill(m, 'Where is the code?', '/srv/other');
  await press(byText(m.box, 'button', 'More settings'));
  await fill(m, 'Main line', 'trunk');
  await next(m);
  await second.answer(false);
  assert.equal(at(m), 1);
  assert.ok(disabled(m, 'Next'), 'the first answer is still to come');
  assert.equal(refusal(m), undefined);
  await first.answer(true);
  assert.equal(at(m), 1);
  assert.ok(refusal(m));
  assert.equal(shown(m, 'Main line'), 'trunk', 'the one that failed keeps what was typed');
  assert.equal(shown(m, 'Where is the code?'), '/srv/other', 'the one that was saved stays');
});

test('a second failure right after the first is told too, and Next still works', async (t) => {
  const slow = later();
  const answers = [slow.promise, Promise.resolve(false)];
  const m = await screen(t, { values: STORED, answer: () => answers.shift() });
  await goTo(m, 2);
  await type(m, 'Name', 'Other'); await next(m);
  await type(m, 'Name', 'Another');
  await slow.answer(false);
  await next(m); // sends what was typed meanwhile, which fails as well
  assert.equal(m.sent.length, 2);
  assert.equal(at(m), 2);
  assert.ok(refusal(m));
  assert.equal(disabled(m, 'Next'), false);
  await next(m);
  assert.equal(at(m), 3);
});

test('a failure that a newer save of the same field has made good is not told', async (t) => {
  // Tried again before Next was pressed.
  const tries = [false, true];
  const m = await screen(t, { values: STORED, answer: () => tries.shift() });
  await goTo(m, 4);
  await choose(stage(m, 'maintained'));
  await choose(stage(m, 'maintained'));
  await next(m);
  assert.equal(refusal(m), undefined);
  assert.equal(m.done(), 1);

  // The older answer comes last.
  const older = later();
  const saves = [older.promise, true];
  const l = await screen(t, { values: STORED, answer: () => saves.shift() });
  await goTo(l, 4);
  await choose(stage(l, 'maintained'));
  await choose(stage(l, 'development'));
  await next(l);
  await older.answer(false);
  assert.deepEqual(chosen(l), ['development']);
  assert.equal(refusal(l), undefined);
  assert.equal(l.done(), 1);
});

test('an answer that comes after the wizard is gone finishes nothing', async (t) => {
  const slow = later();
  const m = await screen(t, { values: STORED, answer: () => slow.promise });
  await goTo(m, 4);
  await choose(stage(m, 'maintained'));
  await next(m);
  await m.leave();
  await slow.answer(true);
  assert.equal(m.done(), 0);
});

test('Finish is not asked for twice while finishing takes its time, and can be pressed again if it did not work', async (t) => {
  const finishing = later();
  const m = await screen(t, { values: STORED, onDone: () => finishing.promise });
  await goTo(m, 4);
  await next(m);
  await next(m);
  assert.equal(m.done(), 1);
  assert.ok(disabled(m, 'Finish') && disabled(m, 'Back'));
  await finishing.answer(undefined);
  assert.equal(disabled(m, 'Finish'), false);
  await next(m);
  assert.equal(m.done(), 2);
});
