// "Tell the team": whenever Send is off, one line under it says why, and a screen reader hears it with the button
// (every wait has a cause).
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { FeedbackChoices } from '../shared/feedback.ts';

const { FeedbackPanel } = await import('../web/src/app/FeedbackPanel.tsx');

const CHOICES: FeedbackChoices = { projects: [], tasks: [{ id: 'N-7', title: 'Faster board' }], last: null };
const REASONS = [
  'Choose Good or Bad first.',
  'Pick a task first.',
  'There is no task to pick yet. Choose something else above.',
  'Pick something on the screen first.',
  'There is no list to pick a task from. Try again, or choose something else above.',
];

/** Mounts the panel, then answers the choices and has it read them; with null they cannot be read. */
async function open(t: TestContext, choices: FeedbackChoices | null) {
  const { markStale } = await import('../web/src/lib/resource.ts');
  const m = await mount(t, () => createElement(FeedbackPanel, { onClose() {} }));
  if (choices !== null) {
    m.net.on('GET /api/feedback/choices', () => choices);
    await act(async () => { markStale(); });
    await m.settle();
  }
  return m;
}

const radio = (m: Mounted, label: string) => choose(find(m.box, (n) => n.nodeName === 'INPUT' && n.parentNode?.textContent === label));
const verdict = (m: Mounted, value: 'good' | 'bad') => choose(find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.value === value));
const disabled = (n: Node_) => 'disabled' in n.attributes || !!(n as any).disabled;
const lines = (m: Mounted) => (m.box.all() as Node_[]).filter((n) => n.nodeName === 'P' && REASONS.includes(n.textContent));

/** Send is off with exactly this one reason tied to it, or (null) on with no reason at all. */
function expectSend(m: Mounted, reason: string | null) {
  const send = byText(m.box, 'button', 'Send')!;
  const shown = lines(m);
  assert.deepEqual(shown.map((n) => n.textContent), reason === null ? [] : [reason]);
  assert.equal(disabled(send), reason !== null);
  const described = send.attributes['aria-describedby'];
  if (reason === null) assert.equal(described, undefined);
  else {
    assert.ok(described);
    assert.equal(shown[0]!.attributes.id, described);
  }
}

test('at the start Send is off until Good or Bad is chosen', async (t) => {
  const m = await open(t, CHOICES);
  expectSend(m, 'Choose Good or Bad first.');
  await radio(m, 'A task I pick');
  expectSend(m, 'Choose Good or Bad first.');
});

test('"A task I pick" asks for a task until one is chosen', async (t) => {
  const m = await open(t, CHOICES);
  await verdict(m, 'bad');
  await radio(m, 'A task I pick');
  expectSend(m, 'Pick a task first.');
  const select = find(m.box, (n) => n.nodeName === 'SELECT')!;
  await act(async () => { props(select).onChange({ target: { value: 'N-7' }, currentTarget: select }); });
  expectSend(m, null);
});

test('with no task to pick the line says so, and "The last change" turns Send on', async (t) => {
  const m = await open(t, { projects: [], tasks: [], last: null });
  await verdict(m, 'bad');
  await radio(m, 'A task I pick');
  expectSend(m, 'There is no task to pick yet. Choose something else above.');
  await radio(m, 'The last change');
  expectSend(m, null);
});

test('"Something on the screen" asks for a pick until there is one', async (t) => {
  const m = await open(t, CHOICES);
  await verdict(m, 'good');
  await radio(m, 'Something on the screen');
  expectSend(m, 'Pick something on the screen first.');
  await press(byText(m.box, 'button', 'Pick it on the screen'));
  await act(async () => { (document as any).fire('click', { target: m.box }); });
  assert.match(m.view(), /Picked: the page/);
  expectSend(m, null);
});

test('when the choices cannot be read, "A task I pick" keeps Send off and says why', async (t) => {
  const m = await open(t, null);
  await verdict(m, 'good');
  await radio(m, 'A task I pick');
  expectSend(m, 'There is no list to pick a task from. Try again, or choose something else above.');
});

test('while a send is under way no reason shows, even if the form is changed', async (t) => {
  const m = await open(t, CHOICES);
  let answer!: (r: Response) => void;
  m.net.on('POST /api/feedback', () => new Promise<Response>((done) => { answer = done; }));
  await verdict(m, 'good');
  await act(async () => { props(find(m.box, (n) => n.nodeName === 'FORM')).onSubmit({ preventDefault() {} }); });
  await radio(m, 'Something on the screen');
  const sending = byText(m.box, 'button', 'Sending…')!;
  assert.ok(disabled(sending));
  assert.equal(sending.attributes['aria-describedby'], undefined);
  assert.deepEqual(lines(m), []);
  await act(async () => { answer(new Response('{}', { status: 201 })); });
  await m.settle();
});
