// The web screen helper: a `me` passed to mount() is who is signed in when the screen is first drawn, with its mode.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { byText, createElement, mount } from './helpers/web-harness.ts';
import type { Me } from '../shared/api.ts';

const { Words } = await import('../web/src/components/Words.tsx');

const TECH = 'merge failed: exit 1';
const PLAIN = 'The change did not get in.';
const draw = (t: TestContext, me?: Me) => mount(t, () => createElement(Words, { tech: TECH, plain: PLAIN }), { me });

test('mode Advanced, asked of mount, shows the technical wording first', async (t) => {
  const m = await draw(t, { user: { id: 'u1', name: 'Owner' }, mode: 'advanced', setup: 'guided' });
  assert.ok(m.view().includes(TECH));
  assert.equal(m.view().includes(PLAIN), false);
  assert.ok(byText(m.box, 'button', 'Show plain wording'));
});

test('with no me asked of mount the plain wording is first, also after an Advanced screen', async (t) => {
  const m = await draw(t);
  assert.ok(m.view().includes(PLAIN));
  assert.equal(m.view().includes(TECH), false);
  assert.ok(byText(m.box, 'button', 'Show technical detail'));
});
