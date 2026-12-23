// A failing daily safety copy on the open screens: it arrives with a 'loops' message, and both places show the plain
// wording, or in Advanced the technical one.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { byText, createElement, eventSources, mount, press } from './helpers/web-harness.ts';
import type { Mounted } from './helpers/web-harness.ts';
import { until } from './helpers/settle.ts';

const { SafetyCopies } = await import('../web/src/screens/account/SafetyCopies.tsx');
const { CopyNotice } = await import('../web/src/screens/now/CopyNotice.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { clearResources, refreshAll } = await import('../web/src/lib/resource.ts');
const { openStream } = await import('../web/src/lib/stream.ts');

const PLAIN = "Today's safety copy could not be made.";
const TECH = 'daily safety copy failed: ENOSPC';
const WELL = { daily: [], manual: [], last_error: null };
const FAILED = { ...WELL, last_error: PLAIN, last_failure: { code: 'backup_daily_failed', tech: TECH, plain: PLAIN } };
const PLACES = [['Safety copies', SafetyCopies], ['the notice on Now', CopyNotice]] as const;

async function draw(t: TestContext, Place: typeof SafetyCopies | typeof CopyNotice, first: object, mode: 'simple' | 'advanced' = 'simple') {
  clearResources();
  const state = { answer: first };
  const m = await mount(t, () => createElement(MemoryRouter, { children: createElement(Place) }));
  m.net.routes.set('GET /api/backups', () => state.answer);
  await act(async () => { setMe({ user: { id: 'u1', name: 'Owner' }, mode, setup: 'guided' }); refreshAll(); });
  await m.settle();
  return { ...m, state };
}
const reads = (m: Mounted) => m.net.sent.filter((s) => s.method === 'GET' && s.path === '/api/backups').length;

test('an open Safety copies screen shows a new failure after a message about loops', async (t) => {
  const m = await draw(t, SafetyCopies, WELL);
  await act(async () => openStream());
  assert.equal(m.view().includes('Warning'), false);
  m.state.answer = FAILED;
  const before = reads(m);
  await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic: 'loops' }) }); });
  await until(() => reads(m) > before, 'the safety copies read again');
  await m.settle();
  assert.ok(m.view().includes(`Warning: ${PLAIN}`));
});

for (const [name, Place] of PLACES) {
  test(`${name}: the normal view shows the plain wording, the technical one only when asked for`, async (t) => {
    const m = await draw(t, Place, FAILED);
    assert.ok(m.view().includes(`Warning: ${PLAIN}`));
    assert.equal(m.view().includes(TECH), false);
    await press(byText(m.box, 'button', 'Show technical detail'));
    assert.ok(m.view().includes(TECH));
  });

  test(`${name}: Advanced shows the technical wording`, async (t) => {
    const m = await draw(t, Place, FAILED, 'advanced');
    assert.ok(m.view().includes(`Warning: ${TECH}`));
    assert.equal(m.view().includes(PLAIN), false);
  });

  test(`${name}: an answer without the full form still shows the sentence`, async (t) => {
    const m = await draw(t, Place, { ...WELL, last_error: PLAIN }, 'advanced');
    assert.ok(m.view().includes(`Warning: ${PLAIN}`));
    assert.equal(byText(m.box, 'button', 'Show plain wording'), undefined);
  });
}
