// After an idea is sent, the panel and the Now box show the sentence the server answered with, and the usual one when the
// answer has none.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, find, json, mount, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { words } from '../shared/words.ts';

const { IdeaPanel, IDEA_SAVED } = await import('../web/src/app/IdeaPanel.tsx');
const { Ask } = await import('../web/src/screens/now/Ask.tsx');

const NOTE = words('idea_saved_no_project', { id: 'i1' });

async function send(m: Mounted, node: 'TEXTAREA' | 'INPUT', reply: object) {
  m.net.on('POST /api/ideas', () => json(201, reply));
  const field = find(m.box, (n) => n.nodeName === node) as Node_;
  await act(async () => { props(field).onChange({ target: { value: 'Show a message' }, currentTarget: field }); });
  await act(async () => { props(find(m.box, (n) => n.nodeName === 'FORM')).onSubmit({ preventDefault() {} }); });
  await m.settle();
}
const said = (m: Mounted) => (m.box.all() as Node_[]).filter((n) => n.attributes.role === 'status').map((n) => n.textContent);

const panel = (t: TestContext) => mount(t, () => createElement(IdeaPanel, { onClose() {} }));
const box = (t: TestContext) => {
  const router = createMemoryRouter([{ path: '*', element: createElement(Ask, { since: 0 }) }], { initialEntries: ['/now'] });
  return mount(t, () => createElement(RouterProvider, { router }));
};

for (const [name, open, node] of [['the Idea panel', panel, 'TEXTAREA'], ['the Now box', box, 'INPUT']] as const) {
  test(`${name} shows the reply's own sentence`, async (t) => {
    const m = await open(t);
    await send(m, node, { id: 'i1', note: NOTE });
    assert.ok(said(m).includes(NOTE.plain));
    assert.ok(!said(m).includes(IDEA_SAVED));
  });

  test(`${name} shows the usual sentence when the reply has none`, async (t) => {
    const m = await open(t);
    await send(m, node, { id: 'i1' });
    assert.ok(said(m).includes(IDEA_SAVED));
  });
}

test('the usual sentence is the one in the words list', () => {
  assert.equal(IDEA_SAVED, words('idea_saved_shaping').plain);
});
