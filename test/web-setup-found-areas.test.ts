// "Use these areas" under the files that need extra care (web/src/screens/setup/ReadProject.tsx), with stubbed answers:
// one press sends one request, Undo is offered, "In use" follows, and a refusal speaks both wordings.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { byText, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { ReadProject } = await import('../web/src/screens/setup/ReadProject.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const PATHS = ['server/auth.ts', 'deploy/**'];
const NOTE = { code: 'found_areas_added', tech: 'areas added from the reading: 4', plain: 'Added. These files now get extra care.' };
const REFUSAL = { error: 'No files that need extra care were found.', tech: 'areas refused: no reading', code: 'read_no_areas' };

async function page(t: TestContext, o: { mode?: 'simple' | 'advanced'; paths?: string[] } = {}) {
  const found = { tools: 'TypeScript.', how_to_test: 'A script.', release: 'By hand.', activity: 'Daily.', checks: [], stage: 'development', sensitive_areas: o.paths ?? PATHS };
  const server = { areas: [] as { globs: string[] }[], refuse: false };
  let show: () => void = () => {};
  const { useState } = await import('react');
  function Later() {
    const [on, set] = useState(false); show = () => set(true);
    return on ? createElement('div', null, createElement(ReadProject, { draftId: 'p2', stage: 'development', onChange: async () => true }), createElement(ToastHost)) : null;
  }
  const m = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects/p2/read', () => ({ state: 'done', found, failure: null, cost_usd: 0 }));
  m.net.on('GET /api/projects/p2/checks', () => ({ static: [], full: [], timeout_s: 600 }));
  m.net.on('GET /api/projects/p2/areas', () => ({ areas: server.areas }));
  m.net.on('POST /api/projects/p2/read/areas', () => {
    if (server.refuse) return json(409, REFUSAL);
    server.areas = [{ globs: PATHS }];
    return new Response(JSON.stringify({ changeId: 'c3', note: NOTE }), { status: 200, headers: { 'x-change-id': 'c3' } });
  });
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'all' }); show(); });
  await m.settle();
  return Object.assign(m, { server });
}

const button = (m: { box: Node_ }) => byText(m.box, 'button', 'Use these areas');
const posts = (m: Awaited<ReturnType<typeof page>>) => m.net.sent.filter((s) => s.method === 'POST' && s.path === '/api/projects/p2/read/areas');

test('two quick presses send one request, Undo is offered and In use takes the keyboard', async (t) => {
  const m = await page(t);
  await act(async () => { const b = button(m)!; (b as any).focus(); props(b).onClick(); props(b).onClick(); });
  await m.settle();
  assert.equal(posts(m).length, 1);
  assert.equal(posts(m)[0]!.body, undefined);
  assert.ok(m.box.textContent.includes(NOTE.plain));
  assert.ok(byText(m.box, 'button', 'Undo'));
  assert.ok(!button(m));
  assert.equal((m.box.ownerDocument as any).activeElement.textContent, 'In use');
  assert.equal(dialogs(m.box).length, 0);
});

test('a project whose area already holds the files says In use', async (t) => {
  const m = await page(t);
  m.server.areas = [{ globs: ['pay/**', ...PATHS] }];
  const { markStale } = await import('../web/src/lib/resource.ts');
  await act(async () => markStale('loops'));
  await m.settle();
  assert.ok(!button(m));
});

test('an area holding the wider pattern for each file says In use', async (t) => {
  const m = await page(t);
  m.server.areas = [{ globs: ['server/auth.ts*', 'deploy/**'] }];
  const { markStale } = await import('../web/src/lib/resource.ts');
  await act(async () => markStale('loops'));
  await m.settle();
  assert.ok(!button(m));
});

for (const mode of ['simple', 'advanced'] as const) {
  test(`${mode}: a refusal is an alert beside the button, with both wordings`, async (t) => {
    const m = await page(t, { mode });
    m.server.refuse = true;
    await press(button(m));
    await m.settle();
    const alert = find(m.box, (n) => n.attributes.role === 'alert')!;
    const simple = mode === 'simple';
    assert.ok(alert.textContent.includes(simple ? REFUSAL.error : REFUSAL.tech));
    await press(byText(alert, 'button', simple ? 'Show technical detail' : 'Show plain wording'));
    assert.ok(alert.textContent.includes(simple ? REFUSAL.tech : REFUSAL.error));
    assert.ok(button(m));
    assert.equal(dialogs(m.box).length, 0);
  });
}

test('no files found: no button, and the areas are not asked for', async (t) => {
  const m = await page(t, { paths: [] });
  assert.ok(byText(m.box, 'h3', 'What I suggest'));
  assert.ok(!button(m));
  assert.deepEqual(m.net.sent.filter((s) => s.path.endsWith('/areas')), []);
});
