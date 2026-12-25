// A task's detail says which part of the plan it builds, directly under the line with the project (shared/task-detail.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { createElement, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import type { Mode } from '../shared/api.ts';

const { Detail } = await import('../web/src/screens/now/Detail.tsx');

const PART = { tech: 'builds plan item I-1, part 1 of the plan: "Write a note"', plain: 'This builds a part of your plan: "Write a note".' };
const task = (part?: TaskDetail['part']): TaskDetail => ({
  id: 'N-1', stage: 'ready', priority: 'medium', title: 'Title of N-1', projectName: 'Notch',
  status: { tech: 'queued', plain: 'Waiting its turn.' }, attempts: [],
  assignees: [{ value: 'auto', label: { tech: 'Automatic', plain: 'Automatic' } }], assigned: 'auto',
  reason: { tech: 'not assigned yet', plain: 'Nobody has this task yet.' }, ...(part && { part }),
});

async function drawn(t: TestContext, part: TaskDetail['part'], mode: Mode) {
  const m = await mount(t, () => createElement(Detail, { task: task(part), onClose: () => {} }), { me: null });
  const { setMe } = await import('../web/src/lib/me.ts');
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }));
  const all = m.box.all() as Node_[];
  return { all, text: all.find((n) => n.attributes.role === 'dialog')!.textContent };
}
const times = (text: string, part: string) => text.split(part).length - 1;
/** The paragraph right after the one that names the project. */
const under = (all: Node_[]) => {
  const paragraphs = all.filter((n) => n.nodeName === 'P');
  return paragraphs[paragraphs.findIndex((p) => p.textContent.includes('Notch')) + 1]!;
};

for (const [mode, shown, hidden] of [['simple', PART.plain, PART.tech], ['advanced', PART.tech, PART.plain]] as const) {
  test(`${mode} shows only its own sentence, once, under the line with the project`, async (t) => {
    const { all, text } = await drawn(t, PART, mode);
    assert.equal(times(text, shown), 1, text);
    assert.equal(times(text, hidden), 0, text);
    assert.equal(under(all).textContent, shown);
    assert.equal(under(all).attributes.class, 'text-mut');
  });

  test(`${mode} adds nothing for a task without a part`, async (t) => {
    const without = (await drawn(t, undefined, mode)).text;
    const withPart = (await drawn(t, PART, mode)).text;
    assert.equal(withPart.replace(shown, ''), without);
  });
}

test('a text that holds markup is shown as those characters', async (t) => {
  const plain = 'This builds a part of your plan: "<b>bold</b> & <img src=x>".';
  const { all } = await drawn(t, { tech: plain, plain }, 'simple');
  assert.equal(under(all).textContent, plain);
  assert.equal(all.filter((n) => n.nodeName === 'B' || n.nodeName === 'IMG').length, 0);
});
