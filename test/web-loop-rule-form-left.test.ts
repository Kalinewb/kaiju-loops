// Editing a rule whose person left: both wordings name them in the words the form shows, never with an empty name.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopTeamScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const PEOPLE = [{ id: 'p-eng', name: 'Engineer' }, { id: 'p-rev', name: 'Reviewer' }];
const rule = (personId: string, thenPersonId: string | null) => ({
  id: 'r1', sort: 1, match: { area: 'database' }, personId, person: 'Someone', tier: 'strong', thenPersonId, thenPerson: null,
  labelPlain: 'Work in database → Someone on stronger', labelTech: 'area:database → Someone (strong)',
});

async function edit(t: TestContext, r: ReturnType<typeof rule>) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/loop/:project/team', element: createElement(Fragment, null, createElement(LoopTeamScreen), createElement(ToastHost)) }], { initialEntries: ['/loop/p1/team'] });
  const m = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [{ id: 'a1', name: 'database', globs: ['db/**'] }] }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [r] }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: PEOPLE, choices: { providers: [] } }));
  m.net.on('PATCH /api/rules/r1', () => ({ changeId: 'c1', note: { code: 'x', tech: 'x', plain: 'Rule changed.' } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }); show(true); });
  await m.settle();
  await press(find(m.box, (n) => n.attributes['aria-label'] === `Edit: ${r.labelPlain}`)!);
  const form = () => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === 'Edit a rule')!;
  return {
    async set(label: string, value: string) {
      const l = find(form(), (n) => n.nodeName === 'LABEL' && n.textContent.trim() === label)!;
      const c: Node_ = find(form(), (n) => n.attributes.id !== undefined && n.attributes.id === l.attributes.for)!;
      await act(async () => { props(c).onChange({ target: { value }, currentTarget: { value } }); });
    },
    async save() {
      await press(find(form(), (n) => n.nodeName === 'BUTTON' && n.textContent.trim() === 'Save this rule')!);
      await m.settle();
      return m.net.sent.filter((s) => s.method !== 'GET').map((s) => s.body);
    },
  };
}

test('with the first person gone, changing only the strength names them in both wordings', async (t) => {
  const f = await edit(t, rule('p-gone', null));
  await f.set('On', 'standard');
  assert.deepEqual(await f.save(), [{
    tier: 'standard',
    labelPlain: 'Work in database → Someone no longer here on standard',
    labelTech: 'area:database → Someone no longer here (standard)',
  }]);
});

test('with the second person gone, changing only the strength names them in both wordings', async (t) => {
  const f = await edit(t, rule('p-eng', 'p-gone'));
  await f.set('On', 'standard');
  assert.deepEqual(await f.save(), [{
    tier: 'standard',
    labelPlain: 'Work in database → Engineer on standard, then Someone no longer here',
    labelTech: 'area:database → Engineer (standard), then Someone no longer here',
  }]);
});

test('choosing people who are there puts their names in both wordings', async (t) => {
  const f = await edit(t, rule('p-gone', 'p-gone'));
  await f.set('Give it to', 'p-eng');
  await f.set('Then', 'p-rev');
  assert.deepEqual(await f.save(), [{
    personId: 'p-eng',
    thenPersonId: 'p-rev',
    labelPlain: 'Work in database → Engineer on stronger, then Reviewer',
    labelTech: 'area:database → Engineer (strong), then Reviewer',
  }]);
});

test('saving without a change sends no wordings', async (t) => {
  const f = await edit(t, rule('p-gone', 'p-gone'));
  for (const body of await f.save()) assert.deepEqual(body, {});
});
