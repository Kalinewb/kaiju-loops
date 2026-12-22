// The Idea and Feedback panels with real choices: projects, tasks and the last change from GET /api/feedback/choices,
// the chosen ids sent, and Undo after a send (no dialog). When the choices cannot be read they stay as they always were.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { FeedbackChoices } from '../shared/feedback.ts';

const { IdeaPanel } = await import('../web/src/app/IdeaPanel.tsx');
const { FeedbackPanel } = await import('../web/src/app/FeedbackPanel.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const CHOICES: FeedbackChoices = {
  projects: [{ id: 'p1', name: 'Notch' }, { id: 'p2', name: 'Kaiju Planner' }],
  tasks: [{ id: 'N-12', title: 'Describe any installed plugin' }, { id: 'N-7', title: 'Faster board' }],
  last: { id: 'N-12', title: 'Describe any installed plugin' },
};
const ME = (mode: 'simple' | 'advanced') => ({ user: { id: 'u1', name: 'Owner' }, mode, setup: 'guided' as const });

/** A reply that names the change it recorded, as the server does. */
const recorded = (status: number, body: unknown, changeId: string) => new Response(JSON.stringify(body), { status, headers: { 'x-change-id': changeId } });
const posts = (m: Mounted) => m.net.sent.filter((s) => s.method === 'POST').map((s) => [s.path, s.body]);
const options = (m: Mounted) => (m.box.all() as Node_[]).filter((n) => n.nodeName === 'OPTION').map((n) => n.textContent);
const select = (m: Mounted, name?: string) => find(m.box, (n) => n.nodeName === 'SELECT' && (name === undefined || n.attributes['aria-label'] === name))!;
const pick = (m: Mounted, value: string, name?: string) => { const s = select(m, name); return act(async () => { props(s).onChange({ target: { value }, currentTarget: s }); }); };
const disabled = (n: Node_) => 'disabled' in n.attributes || !!(n as any).disabled;
const submit = async (m: Mounted) => { await act(async () => { props(find(m.box, (n) => n.nodeName === 'FORM')).onSubmit({ preventDefault() {} }); }); await m.settle(); };
const type = (m: Mounted, node: string, value: string) => { const n = find(m.box, (x) => x.nodeName === node)!; return act(async () => { props(n).onChange({ target: { value }, currentTarget: n }); }); };

/** Mounts the panel, then answers the choices and has it read them: what happens when a panel opens on a live page. */
async function open(t: TestContext, which: 'idea' | 'feedback', choices: unknown | null, mode: 'simple' | 'advanced' = 'simple') {
  const { markStale } = await import('../web/src/lib/resource.ts');
  const { setMe } = await import('../web/src/lib/me.ts');
  const Panel = which === 'idea' ? IdeaPanel : FeedbackPanel;
  const m = await mount(t, () => createElement(Fragment, null, createElement(Panel, { onClose() {} }), createElement(ToastHost)), { me: ME(mode) });
  await act(async () => { setMe(ME(mode)); });
  if (choices !== null) {
    m.net.on('GET /api/feedback/choices', () => choices as object);
    await act(async () => { markStale(); });
    await m.settle();
  }
  return m;
}

test('Idea lists the projects after "All projects" and sends the chosen id', async (t) => {
  const m = await open(t, 'idea', CHOICES);
  assert.deepEqual(options(m), ['All projects', 'Notch', 'Kaiju Planner']);
  m.net.on('POST /api/ideas', () => recorded(201, { id: 'i1' }, 'c1'));
  await type(m, 'TEXTAREA', 'Make the board faster');
  await pick(m, 'p2');
  await submit(m);
  assert.deepEqual(posts(m), [['/api/ideas', { text: 'Make the board faster', project: 'p2' }]]);
  assert.match(m.view(), /Saved\. The product manager is shaping it/);
});

test('Idea with "All projects" sends no project', async (t) => {
  const m = await open(t, 'idea', CHOICES);
  m.net.on('POST /api/ideas', () => recorded(201, { id: 'i1' }, 'c1'));
  await type(m, 'TEXTAREA', 'An idea');
  await submit(m);
  assert.deepEqual(posts(m), [['/api/ideas', { text: 'An idea' }]]);
});

test('Idea offers Undo after a send, and pressing it posts to /api/undo/ with the change id', async (t) => {
  const m = await open(t, 'idea', CHOICES);
  m.net.on('POST /api/ideas', () => recorded(201, { id: 'i1' }, 'c-idea'));
  m.net.on('POST /api/undo/c-idea', () => ({ ok: true, changeId: 'c-undo' }));
  await type(m, 'TEXTAREA', 'Make the board faster');
  await submit(m);
  assert.match(m.view(), /Idea added\./);
  assert.equal(dialogs(m.box).length, 1, 'only the panel: no confirmation dialog');
  await press(byText(m.box, 'button', 'Undo'));
  await m.settle();
  assert.deepEqual(posts(m).map((p) => p[0]), ['/api/ideas', '/api/undo/c-idea']);
  assert.match(m.view(), /Idea taken back\./);
  assert.ok(find(m.box, (n) => n.nodeName === 'TEXTAREA'), 'the form is back, to change or send again');
  assert.equal(m.view().includes('Saved. The product manager'), false);
});

test('Idea without readable choices offers "All projects" only, as before, and still saves', async (t) => {
  const m = await open(t, 'idea', null);
  assert.deepEqual(options(m), ['All projects']);
  m.net.on('POST /api/ideas', () => json(201, { id: 'i1' }));
  await type(m, 'TEXTAREA', 'x');
  await submit(m);
  assert.match(m.view(), /Saved\. The product manager is shaping it/);
  assert.equal(byText(m.box, 'button', 'Undo'), undefined, 'no change id, no Undo');
});

test('Feedback shows the last merged task, by title in Simple mode', async (t) => {
  const m = await open(t, 'feedback', CHOICES);
  assert.match(m.view(), /Describe any installed plugin/);
  assert.equal(m.view().includes('N-12'), false);
  assert.equal(m.view().includes('Nothing has merged yet.'), false);
});

test('Feedback shows the task id before the title in Advanced mode', async (t) => {
  const m = await open(t, 'feedback', CHOICES, 'advanced');
  assert.match(m.view(), /N-12 · Describe any installed plugin/);
  await choose(find(m.box, (n) => n.nodeName === 'INPUT' && n.parentNode?.textContent === 'A task I pick'));
  assert.deepEqual(options(m), ['Pick a task', 'N-12 · Describe any installed plugin', 'N-7 · Faster board']);
});

test('Feedback says "Nothing has merged yet." when nothing has merged, and "No tasks yet" with no tasks', async (t) => {
  const m = await open(t, 'feedback', { projects: [], tasks: [], last: null });
  assert.match(m.view(), /Nothing has merged yet\./);
  await choose(find(m.box, (n) => n.nodeName === 'INPUT' && n.parentNode?.textContent === 'A task I pick'));
  assert.deepEqual(options(m), ['No tasks yet']);
  assert.ok(disabled(select(m, 'Task')));
  await choose(find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.value === 'good'));
  assert.ok(disabled(byText(m.box, 'button', 'Send')!), 'with no task to pick, Send waits');
});

test('Feedback: "A task I pick" lists titles, Send waits until one is chosen, then sends its id', async (t) => {
  const m = await open(t, 'feedback', CHOICES);
  await choose(find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.value === 'bad'));
  await choose(find(m.box, (n) => n.nodeName === 'INPUT' && n.parentNode?.textContent === 'A task I pick'));
  assert.deepEqual(options(m), ['Pick a task', 'Describe any installed plugin', 'Faster board']);
  assert.ok(!disabled(select(m, 'Task')), 'the list can be used');
  const send = () => byText(m.box, 'button', 'Send')!;
  assert.ok(disabled(send()), 'nothing chosen yet');
  await submit(m);
  assert.deepEqual(posts(m), [], 'pressing Enter does not send either');
  m.net.on('POST /api/feedback', () => recorded(201, { id: 'f1', text: 'Saved. The product manager turns it into a task or a rule, and tells you which.' }, 'c-fb'));
  await pick(m, 'N-7', 'Task');
  assert.ok(!disabled(send()));
  await submit(m);
  assert.deepEqual(posts(m), [['/api/feedback', { verdict: 'bad', about: { kind: 'task', id: 'N-7' } }]]);
});

test('Feedback about the last change sends no id, offers Undo, and Undo posts to /api/undo/ with the change id', async (t) => {
  const m = await open(t, 'feedback', CHOICES);
  m.net.on('POST /api/feedback', () => recorded(201, { id: 'f1', text: 'Saved as a lesson: the team keeps doing this.' }, 'c-fb'));
  m.net.on('POST /api/undo/c-fb', () => ({ ok: true, changeId: 'c-undo' }));
  await choose(find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.value === 'good'));
  await submit(m);
  assert.deepEqual(posts(m), [['/api/feedback', { verdict: 'good', about: { kind: 'last' } }]]);
  assert.match(m.view(), /Saved as a lesson: the team keeps doing this\./);
  assert.match(m.view(), /Feedback sent\./);
  assert.equal(dialogs(m.box).length, 1, 'only the panel: no confirmation dialog');
  await press(byText(m.box, 'button', 'Undo'));
  await m.settle();
  assert.deepEqual(posts(m).map((p) => p[0]), ['/api/feedback', '/api/undo/c-fb']);
  assert.match(m.view(), /Feedback taken back\./);
  assert.equal(m.view().includes('Saved as a lesson'), false, 'the panel no longer says it is saved');
  assert.ok(byText(m.box, 'button', 'Send'), 'the form is back');
});

test('Feedback without readable choices says so, offers a retry, and keeps "A task I pick" from being sent', async (t) => {
  const m = await open(t, 'feedback', null);
  assert.match(m.view(), /The list of tasks could not be read\./);
  assert.ok(byText(m.box, 'button', 'Try again'));
  await choose(find(m.box, (n) => n.nodeName === 'INPUT' && n.parentNode?.textContent === 'A task I pick'));
  assert.deepEqual(options(m), []);
  assert.ok(!select(m, 'Task'), 'no list was read, so there is no select');
  await choose(find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.value === 'bad'));
  assert.ok(disabled(byText(m.box, 'button', 'Send')!));
  assert.match(m.view(), /There is no list to pick a task from\. Try again, or choose something else above\./);
  await choose(find(m.box, (n) => n.nodeName === 'INPUT' && n.parentNode?.textContent === 'The last change'));
  assert.ok(!disabled(byText(m.box, 'button', 'Send')!));
  m.net.on('POST /api/feedback', () => json(404, { error: 'Not found' }));
  await submit(m);
  assert.match(m.view(), /This is not built yet\./);
  assert.deepEqual(posts(m), [['/api/feedback', { verdict: 'bad', about: { kind: 'last' } }]]);
});
