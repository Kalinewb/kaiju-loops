// The per-device view choice: in the one view every text is plain first, whatever mode the person has.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { byText, createElement, mount, store } from './helpers/web-harness.ts';

const { Words } = await import('../web/src/components/Words.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { getView, setView, VIEW_KEY } = await import('../web/src/lib/view.ts');
const advanced = { user: { id: 'u', name: 'O' }, mode: 'advanced' as const, setup: 'guided' as const };
const words = () => createElement(Words, { tech: 't-x', plain: 'Plain x.' });

test('in the one view an Advanced person still sees the plain wording first', async (t) => {
  const m = await mount(t, words, { me: null, saved: { [VIEW_KEY]: 'one' } });
  await act(async () => setMe(advanced));
  assert.ok(m.view().includes('Plain x.'));
  assert.ok(byText(m.box, 'button', 'Show technical detail'));
});

test('with no view saved an Advanced person sees the technical wording first', async (t) => {
  const m = await mount(t, words, { me: null });
  await act(async () => setMe(advanced));
  assert.ok(m.view().includes('t-x'));
  assert.ok(byText(m.box, 'button', 'Show plain wording'));
});

test('choosing the one view saves it on the device and redraws at once', async (t) => {
  const m = await mount(t, words, { me: null });
  await act(async () => setMe(advanced));
  assert.ok(m.view().includes('t-x'));
  await act(async () => setView('one'));
  assert.equal(store.get(VIEW_KEY), 'one');
  assert.ok(m.view().includes('Plain x.'));
});

test('a stored value that is not a view reads as modes, and setView ignores it', async (t) => {
  await mount(t, words, { me: null, saved: { [VIEW_KEY]: 'nonsense' } });
  assert.equal(getView(), 'modes');
  setView('nonsense' as never);
  assert.equal(store.get(VIEW_KEY), 'nonsense');
});
