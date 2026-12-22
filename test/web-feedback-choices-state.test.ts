// "Tell the team" while the list of tasks is loading or cannot be read: it says which, claims nothing it does not know,
// offers to read again, and never sends "A task I pick" without a task.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { FeedbackChoices } from '../shared/feedback.ts';

const { FeedbackPanel } = await import('../web/src/app/FeedbackPanel.tsx');

const URL = 'GET /api/feedback/choices';
const CHOICES: FeedbackChoices = { projects: [], tasks: [{ id: 'N-7', title: 'Faster board' }], last: { id: 'N-7', title: 'Faster board' } };
const LOADING = 'Loading the tasks';
const UNREADABLE = 'The list of tasks could not be read.';
const WAIT = 'Wait for the tasks to load, or choose something else above.';
const NO_LIST = 'There is no list to pick a task from. Try again, or choose something else above.';

/** Mounts a closed page, sets how the choices are answered, then opens the panel: its first read meets that answer. */
async function open(t: TestContext, answer: () => Response | object, waiting = false) {
  let show!: () => void;
  function Page() {
    const [shown, setShown] = useState(false);
    show = () => setShown(true);
    return shown ? createElement(FeedbackPanel, { onClose() {} }) : null;
  }
  const m = await mount(t, () => createElement(Page));
  m.net.on(URL, answer);
  m.net.on('POST /api/feedback', () => json(201, {}));
  await act(async () => { show(); });
  if (!waiting) await m.settle(); // a held answer never settles
  return m;
}
/** An answer that arrives when the test says so. */
function held() {
  let give!: (r: Response) => void;
  const reply = new Promise<Response>((done) => { give = done; });
  return { answer: () => reply as unknown as object, give: async (m: Mounted, r: Response) => { await act(async () => { give(r); }); await m.settle(); } };
}

const radio = (m: Mounted, label: string) => choose(find(m.box, (n) => n.nodeName === 'INPUT' && n.parentNode?.textContent === label));
const bad = (m: Mounted) => choose(find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.value === 'bad'));
const disabled = (n: Node_) => 'disabled' in n.attributes || !!(n as any).disabled;
const send = (m: Mounted) => byText(m.box, 'button', 'Send')!;
const submit = async (m: Mounted) => { await act(async () => { props(find(m.box, (n) => n.nodeName === 'FORM')).onSubmit({ preventDefault() {} }); }); await m.settle(); };
const posted = (m: Mounted) => m.net.sent.filter((s) => s.method === 'POST').map((s) => s.body.about);
const has = (m: Mounted, words: string) => m.view().includes(words);

test('while the choices load it says so, and only "A task I pick" has to wait', async (t) => {
  const h = held();
  const m = await open(t, h.answer, true);
  assert.ok(has(m, LOADING));
  assert.equal(has(m, 'Nothing has merged yet.'), false);
  assert.equal(has(m, UNREADABLE), false);
  await bad(m);
  assert.ok(!disabled(send(m)), 'the last change can be sent');
  await radio(m, 'A task I pick');
  assert.ok(has(m, LOADING));
  assert.equal(has(m, 'No tasks yet'), false);
  assert.ok(disabled(send(m)));
  assert.ok(has(m, WAIT));
  // Enter on the form, without waiting for the page to settle: the choices are still on their way.
  await act(async () => { props(find(m.box, (n) => n.nodeName === 'FORM')).onSubmit({ preventDefault() {} }); });
  assert.deepEqual(posted(m), []);
  await h.give(m, json(200, CHOICES));
  assert.equal(has(m, LOADING), false);
  assert.ok(has(m, 'Pick a task first.'));
});

test('when the choices cannot be read it says so, offers a retry and never names a task without its id', async (t) => {
  const m = await open(t, () => json(500, { error: 'x' }));
  assert.ok(has(m, UNREADABLE));
  assert.ok(byText(m.box, 'button', 'Try again'));
  assert.equal(has(m, 'Nothing has merged yet.'), false);
  assert.equal(has(m, LOADING), false);
  await bad(m);
  await radio(m, 'A task I pick');
  assert.ok(has(m, UNREADABLE));
  assert.ok(disabled(send(m)));
  assert.ok(has(m, NO_LIST));
  await submit(m);
  assert.deepEqual(posted(m), []);
  await radio(m, 'The last change');
  await submit(m);
  assert.deepEqual(posted(m), [{ kind: 'last' }]);
});

test('"Try again" reads the choices again, keeps the keyboard in the panel, and then a task can be sent', async (t) => {
  const m = await open(t, () => json(500, { error: 'x' }));
  await bad(m);
  await radio(m, 'A task I pick');
  const h = held();
  m.net.on(URL, h.answer);
  await press(byText(m.box, 'button', 'Try again'));
  assert.ok(has(m, LOADING));
  assert.equal(has(m, UNREADABLE), false);
  assert.ok((document.activeElement as any)?.parentNode?.textContent === 'A task I pick', 'the keyboard is on the chosen subject');
  await h.give(m, json(200, CHOICES));
  assert.equal(has(m, LOADING), false);
  assert.equal(byText(m.box, 'button', 'Try again'), undefined);
  const select = find(m.box, (n) => n.nodeName === 'SELECT')!;
  await act(async () => { props(select).onChange({ target: { value: 'N-7' }, currentTarget: select }); });
  await submit(m);
  assert.deepEqual(posted(m), [{ kind: 'task', id: 'N-7' }]);
});

test('"Nothing has merged yet." is said only when the choices were read and there is no last change', async (t) => {
  const m = await open(t, () => ({ projects: [], tasks: [], last: null }));
  assert.ok(has(m, 'Nothing has merged yet.'));
  assert.equal(has(m, LOADING), false);
  assert.equal(has(m, UNREADABLE), false);
});
