// In "One view for everyone" the setup page opens in Guided, whatever mode is stored; a stored setup choice still wins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { createElement, mount } from './helpers/web-harness.ts';
import type { TestContext } from 'node:test';
import type { Me } from '../shared/api.ts';

const { getSetupView, useSetupView } = await import('../web/src/lib/setup-view.ts');
const { setMe } = await import('../web/src/lib/me.ts');

const Probe = () => createElement('p', null, useSetupView());
const user = { id: 'u1', name: 'Owner' };
const run = async (t: TestContext, me: Omit<Me, 'setup'> & { setup?: Me['setup'] }, saved: Record<string, string>) => {
  const m = await mount(t, () => createElement(Probe), { saved });
  await act(async () => { setMe(me as Me); });
  return m;
};

test('one view: an Advanced owner with no stored setup gets Guided', async (t) => {
  const m = await run(t, { user, mode: 'advanced' }, { 'vibmngr-view': 'one' });
  assert.equal(getSetupView(), 'guided');
  assert.equal(m.view(), 'guided');
});

test('two modes: the same owner still gets All settings', async (t) => {
  const m = await run(t, { user, mode: 'advanced' }, {});
  assert.equal(getSetupView(), 'all');
  assert.equal(m.view(), 'all');
});

test('one view: a stored setup choice is kept', async (t) => {
  const m = await run(t, { user, mode: 'advanced', setup: 'all' }, { 'vibmngr-view': 'one' });
  assert.equal(getSetupView(), 'all');
  assert.equal(m.view(), 'all');
});
