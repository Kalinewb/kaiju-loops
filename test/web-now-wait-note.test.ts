// The note under the Now figures shows its plain text in Simple, its technical text in Advanced, and nothing without one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { createElement, mount } from './helpers/web-harness.ts';
import type { NowFigures } from '../shared/now-status.ts';
import type { Mode } from '../shared/api.ts';

const { Status } = await import('../web/src/screens/now/Status.tsx');

const note = { tech: 'test queue on Laptop: 3 queued, median run 43 min over 3 runs, test_slots 1', plain: 'Why so many wait: one test run takes about 43 minutes and only one runs at a time.' };
const figures = (more: Partial<NowFigures> = {}): NowFigures => ({
  atWork: 1, engineers: 2, idle: { tech: 'x', plain: 'y' }, tests: { count: 3, cause: { tech: 't', plain: 'p' } },
  slot: { count: 0, cause: { tech: '', plain: '' } }, mergedToday: 0, ...more,
});

async function shown(t: TestContext, mode: Mode, f: NowFigures) {
  const m = await mount(t, () => createElement(Status, { red: [], figures: f, moves: [] }), { me: null });
  const { setMe } = await import('../web/src/lib/me.ts');
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }));
  return m.box.textContent;
}

test('Simple shows the plain note, not the technical one', async (t) => {
  const text = await shown(t, 'simple', figures({ note }));
  assert.ok(text.includes(note.plain));
  assert.ok(!text.includes('test_slots'));
});

test('Advanced shows the technical note, not the plain one', async (t) => {
  const text = await shown(t, 'advanced', figures({ note }));
  assert.ok(text.includes(note.tech));
  assert.ok(!text.includes('Why so many wait'));
});

test('without a note nothing shows', async (t) => {
  assert.ok(!(await shown(t, 'simple', figures())).includes('Why so many wait'));
});
