// "Tell the team" when the list of tasks could not be read: it shows no select and never says there are no tasks. When the
// list is read again by itself while the keyboard is on "Try again", the keyboard goes to the chosen subject.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, find, json, mount, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { FeedbackChoices } from '../shared/feedback.ts';

const { FeedbackPanel } = await import('../web/src/app/FeedbackPanel.tsx');
const { markStale } = await import('../web/src/lib/resource.ts');

const URL = 'GET /api/feedback/choices';
const CHOICES: FeedbackChoices = { projects: [], tasks: [{ id: 'N-7', title: 'Faster board' }], last: { id: 'N-7', title: 'Faster board' } };
const LOADING = 'Loading the tasks';
const UNREADABLE = 'The list of tasks could not be read.';
const NO_LIST = 'There is no list to pick a task from. Try again, or choose something else above.';

/** Mounts a closed page, sets how the choices are answered, then opens the panel: its first read meets that answer. */
async function open(t: TestContext, answer: () => Response | object) {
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
  await m.settle();
  return m;
}
const unreadable = () => json(500, { error: 'x' });
/** An answer that arrives when the test says so. */
function held() {
  let give!: (r: Response) => void;
  const reply = new Promise<Response>((done) => { give = done; });
  return { answer: () => reply as unknown as object, give: async (m: Mounted, r: Response) => { await act(async () => { give(r); }); await m.settle(); } };
}
/** The list is read again by itself, and the answer is held. */
async function readAgain(m: Mounted) {
  const h = held();
  m.net.on(URL, h.answer);
  await act(async () => { markStale(); });
  return h;
}

const input = (m: Mounted, label: string) => find(m.box, (n) => n.nodeName === 'INPUT' && n.parentNode?.textContent === label)!;
const radio = (m: Mounted, label: string) => choose(input(m, label));
const bad = (m: Mounted) => choose(find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.value === 'bad'));
const select = (m: Mounted) => find(m.box, (n) => n.nodeName === 'SELECT');
const disabled = (n: Node_) => 'disabled' in n.attributes || !!(n as any).disabled;
const sendButton = (m: Mounted) => byText(m.box, 'button', 'Send')!;
const times = (m: Mounted, words: string) => m.view().split(words).length - 1;
const focusOn = async (n: Node_) => { await act(async () => { n.focus(); }); };
const hasKeyboard = (n: Node_) => (document.activeElement as unknown) === n;

test('with a list that could not be read, "A task I pick" has no select and does not say there are no tasks', async (t) => {
  const m = await open(t, unreadable);
  await bad(m);
  await radio(m, 'A task I pick');
  assert.ok(!select(m), 'no select');
  assert.equal(times(m, 'No tasks yet'), 0);
  assert.equal(times(m, UNREADABLE), 1);
  assert.ok(disabled(sendButton(m)));
  assert.equal(times(m, NO_LIST), 1);
});

test('with a list that was read and holds no tasks, the disabled select says "No tasks yet"', async (t) => {
  const m = await open(t, () => ({ projects: [], tasks: [], last: null }));
  await radio(m, 'A task I pick');
  assert.ok(disabled(select(m)!));
  assert.equal(select(m)!.textContent, 'No tasks yet');
});

for (const subject of ['The last change', 'A task I pick']) {
  test(`under "${subject}", the keyboard leaves "Try again" for the chosen radio button when the list is read again by itself`, async (t) => {
    const m = await open(t, unreadable);
    await radio(m, subject);
    await focusOn(byText(m.box, 'button', 'Try again')!);
    const h = await readAgain(m);
    assert.equal(times(m, LOADING), 1);
    assert.ok(!byText(m.box, 'button', 'Try again'));
    assert.ok(hasKeyboard(input(m, subject)), 'the keyboard is on the chosen subject');
    await h.give(m, unreadable());
    assert.ok(byText(m.box, 'button', 'Try again'), '"Try again" is back');
    assert.ok(hasKeyboard(input(m, subject)), 'the keyboard stays on the chosen subject');
  });
}

test('the keyboard in "Say more (optional)" stays there while the list is read again, and a task can then be sent', async (t) => {
  const m = await open(t, unreadable);
  await bad(m);
  await radio(m, 'A task I pick');
  const note = find(m.box, (n) => n.nodeName === 'INPUT' && (props(n) as { type?: string }).type === 'text')!;
  await focusOn(note);
  const h = await readAgain(m);
  assert.equal(times(m, LOADING), 1);
  assert.ok(!select(m), 'no select while the list is read');
  assert.ok(hasKeyboard(note), 'the keyboard was not moved');
  await h.give(m, json(200, CHOICES));
  assert.ok(hasKeyboard(note), 'the keyboard was not moved');
  await act(async () => { props(select(m)!).onChange({ target: { value: 'N-7' }, currentTarget: select(m) }); });
  await act(async () => { props(find(m.box, (n) => n.nodeName === 'FORM')).onSubmit({ preventDefault() {} }); });
  await m.settle();
  assert.deepEqual(m.net.sent.filter((s) => s.method === 'POST').map((s) => s.body.about), [{ kind: 'task', id: 'N-7' }]);
});
