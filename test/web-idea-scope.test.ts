// An idea goes to the project chosen in the top bar, from the Ask box and from "+ Idea". The "+ Idea" select shows what
// will be sent, and says while its project list loads or when it cannot be read.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { Ask } = await import('../web/src/screens/now/Ask.tsx');
const { IdeaPanel } = await import('../web/src/app/IdeaPanel.tsx');
const { SCOPE_KEY } = await import('../web/src/lib/scope.ts');

const PROJECT = 'p-chosen';
const stored = { [SCOPE_KEY]: PROJECT };
const projects = [{ id: PROJECT, values: { name: 'Chosen' } }, { id: 'p-other', values: { name: 'Other' } }];
const CHOICES = { projects: [{ id: PROJECT, name: 'Chosen' }, { id: 'p-other', name: 'Other' }], tasks: [], last: null };
const LOADING = 'Loading the projects';
const UNREAD = 'The list of projects could not be read.';

type Choices = () => Response | Promise<Response>;
const readable: Choices = () => json(200, CHOICES);
const unreadable: Choices = () => json(500, { error: 'Broken' });

/** Mounts with the project list (and the panel's choices) served from the very first read. */
async function draw(t: TestContext, element: Parameters<typeof mount>[1], saved: Record<string, string>, choices: Choices = readable) {
  let wrapped = false;
  const source = { choices };
  const m = await mount(t, () => {
    if (!wrapped) {
      wrapped = true;
      const inner = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (url === '/api/projects') return json(200, { projects });
        if (url === '/api/feedback/choices') return source.choices();
        return inner(url as never, init);
      }) as typeof fetch;
    }
    return element();
  }, { saved });
  m.net.on('POST /api/ideas', () => json(201, { id: 'i1' }));
  return { ...m, source };
}

const panel = (t: TestContext, saved: Record<string, string>, choices?: Choices) => draw(t, () => createElement(IdeaPanel, { onClose() {} }), saved, choices);
const bodies = (m: Mounted) => m.net.sent.filter((s) => s.method === 'POST').map((s) => s.body);
const node = (m: Mounted, name: string) => find(m.box, (n) => n.nodeName === name)!;
const change = (m: Mounted, name: string, value: string) => { const n = node(m, name); return act(async () => { props(n).onChange({ target: { value }, currentTarget: n }); }); };
const submit = async (m: Mounted) => { await act(async () => { props(node(m, 'FORM')).onSubmit({ preventDefault() {} }); }); await m.settle(); };
const options = (m: Mounted) => (m.box.all() as Node_[]).filter((n) => n.nodeName === 'OPTION');
const names = (m: Mounted) => options(m).map((n) => n.textContent);
/** The name the select shows: the option whose value the select holds. */
const shown = (m: Mounted) => options(m).filter((n) => String(props(n).value) === props(node(m, 'SELECT')).value).map((n) => n.textContent);

async function send(m: Mounted, text: string) {
  await change(m, 'TEXTAREA', text);
  await submit(m);
}

for (const [label, saved, extra] of [['a project stored', stored, { project: PROJECT }], ['nothing stored', {}, {}]] as const) {
  test(`Ask box with ${label}: a typed idea goes where the top bar says`, async (t) => {
    const m = await draw(t, () => createElement(Ask, { since: 1 }), saved);
    await change(m, 'INPUT', 'Make the board faster');
    await submit(m);
    assert.deepEqual(bodies(m), [{ text: 'Make the board faster', ...extra }]);
  });

  test(`Ask box with ${label}: "Add it as an idea" goes there too`, async (t) => {
    const m = await draw(t, () => createElement(Ask, { since: 1 }), saved);
    await change(m, 'INPUT', 'why is the moon round?');
    await submit(m);
    assert.deepEqual(bodies(m), []);
    await press(byText(m.box, 'button', 'Add it as an idea'));
    await m.settle();
    assert.deepEqual(bodies(m), [{ text: 'why is the moon round?', ...extra }]);
  });
}

test('+ Idea starts on the stored project and sends it', async (t) => {
  const m = await panel(t, stored);
  assert.deepEqual(shown(m), ['Chosen']);
  assert.deepEqual(names(m), ['All projects', 'Chosen', 'Other']);
  await send(m, 'An idea');
  assert.deepEqual(bodies(m), [{ text: 'An idea', project: PROJECT }]);
});

test('+ Idea changed to "All projects" sends no project', async (t) => {
  const m = await panel(t, stored);
  await change(m, 'SELECT', 'all');
  assert.deepEqual(shown(m), ['All projects']);
  await send(m, 'An idea');
  assert.deepEqual(bodies(m), [{ text: 'An idea' }]);
});

test('+ Idea with nothing stored starts on "All projects"', async (t) => {
  const m = await panel(t, {});
  assert.deepEqual(shown(m), ['All projects']);
  await send(m, 'An idea');
  assert.deepEqual(bodies(m), [{ text: 'An idea' }]);
});

test('+ Idea keeps the pick and the text after a failed send', async (t) => {
  const m = await panel(t, stored);
  m.net.on('POST /api/ideas', () => json(500, { error: 'Try later.' }));
  await change(m, 'SELECT', 'p-other');
  await send(m, 'An idea');
  assert.match(m.view(), /Try later\./);
  assert.deepEqual(shown(m), ['Other']);
  assert.equal(props(node(m, 'TEXTAREA')).value, 'An idea');
});

test('+ Idea with unreadable choices shows the stored project by name, says so and sends it', async (t) => {
  const m = await panel(t, stored, unreadable);
  assert.deepEqual(shown(m), ['Chosen']);
  assert.ok(m.view().includes(UNREAD));
  assert.ok(byText(m.box, 'button', 'Try again'));
  await send(m, 'An idea');
  assert.deepEqual(bodies(m), [{ text: 'An idea', project: PROJECT }]);
});

test('+ Idea with unreadable choices can still be changed to "All projects"', async (t) => {
  const m = await panel(t, stored, unreadable);
  await change(m, 'SELECT', 'all');
  assert.deepEqual(names(m), ['All projects', 'Chosen']);
  await send(m, 'An idea');
  assert.deepEqual(bodies(m), [{ text: 'An idea' }]);
});

test('+ Idea with a stored project that no longer exists shows "All projects" and sends none', async (t) => {
  const m = await panel(t, { [SCOPE_KEY]: 'p-gone' });
  assert.deepEqual(shown(m), ['All projects']);
  await send(m, 'An idea');
  assert.deepEqual(bodies(m), [{ text: 'An idea' }]);
});

test('+ Idea says it is loading the projects until they arrive, and can send meanwhile', async (t) => {
  let answer!: (r: Response) => void;
  const held = new Promise<Response>((done) => { answer = done; });
  // Mounting waits for every request, so the panel is opened afterwards, with bare act while the request is held.
  let openPanel!: () => void;
  function Later() {
    const [open, setOpen] = useState(false);
    openPanel = () => setOpen(true);
    return open ? createElement(IdeaPanel, { onClose() {} }) : null;
  }
  const m = await draw(t, () => createElement(Later), stored, () => held);
  await act(async () => openPanel());
  assert.ok(m.view().includes(LOADING));
  assert.deepEqual(shown(m), ['Chosen']);
  await change(m, 'TEXTAREA', 'Early');
  // Bare act: the harness cannot settle while a request is held.
  await act(async () => { props(node(m, 'FORM')).onSubmit({ preventDefault() {} }); });
  assert.deepEqual(bodies(m), [{ text: 'Early', project: PROJECT }]);
  await act(async () => { answer(json(200, CHOICES)); });
  await m.settle();
  assert.equal(m.view().includes(LOADING), false);
});

test('+ Idea "Try again" lists the projects, keeps the text and leaves the keyboard on the select', async (t) => {
  const m = await panel(t, {}, unreadable);
  await change(m, 'TEXTAREA', 'Half an idea');
  m.source.choices = readable;
  await press(byText(m.box, 'button', 'Try again'));
  await m.settle();
  assert.deepEqual(names(m), ['All projects', 'Chosen', 'Other']);
  assert.equal(m.view().includes(UNREAD), false);
  assert.equal(props(node(m, 'TEXTAREA')).value, 'Half an idea');
  assert.ok((globalThis.document as any).activeElement === node(m, 'SELECT'), 'the keyboard is on the select');
});

test('+ Idea keeps "Try again" and its place while the list is read again by itself', async (t) => {
  const { markStale } = await import('../web/src/lib/resource.ts');
  const m = await panel(t, {}, unreadable);
  const again = byText(m.box, 'button', 'Try again')!;
  again.focus();
  let answer!: (r: Response) => void;
  const held = new Promise<Response>((done) => { answer = done; });
  m.source.choices = () => held;
  await act(async () => markStale());
  assert.ok(byText(m.box, 'button', 'Try again') === again, 'the same button is still there');
  assert.equal(m.view().includes(LOADING), false);
  await act(async () => { answer(json(200, CHOICES)); });
  await m.settle();
  assert.equal(m.view().includes(UNREAD), false);
});
