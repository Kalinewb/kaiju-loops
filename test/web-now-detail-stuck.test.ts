// A card's detail says why the task is stuck in the mode's wording; a task that is moving says nothing about it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { createElement, mount } from './helpers/web-harness.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import type { Mode } from '../shared/api.ts';

const { Detail } = await import('../web/src/screens/now/Detail.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const STUCK = { tech: 'stuck: 5 h in building', plain: 'Stuck: it has been in building for 5 hours.' };
const task = (stuck: boolean): TaskDetail => ({
  id: 'N-2', stage: 'building', priority: 'high', title: 'Slow one', projectName: 'Notch',
  status: { tech: 'building', plain: 'Being built.' },
  attempts: [], assignees: [{ value: 'auto', label: { tech: 'Automatic', plain: 'Automatic' } }], assigned: 'auto',
  reason: { tech: 'not assigned yet', plain: 'Nobody has this task yet.' },
  ...(stuck && { stuck: STUCK }),
});

async function view(t: TestContext, value: TaskDetail, mode: Mode) {
  const m = await mount(t, () => createElement(Detail, { task: value, onClose: () => {} }), { me: null });
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }));
  return m.view();
}

test('Simple shows the plain stuck text, Advanced the technical one', async (t) => {
  const simple = await view(t, task(true), 'simple');
  assert.match(simple, /Stuck: it has been in building for 5 hours\./);
  assert.equal(simple.includes('stuck: 5 h in building'), false);
  const adv = await view(t, task(true), 'advanced');
  assert.match(adv, /stuck: 5 h in building/);
  assert.equal(adv.includes('Stuck: it has been'), false);
});

test('a detail without stuck shows no text starting with Stuck', async (t) => {
  const v = await view(t, task(false), 'simple');
  assert.match(v, /Slow one/);
  assert.equal(/Stuck/i.test(v), false);
});
