// "Add a project", a later visit: "Go to the Start step" still says that the idea or the answers were never sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, mount, press } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { DRAFT_NAME } from '../shared/setup-schema.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const NOT_ASKED = { code: 'start_talk_not_asked', tech: 'the round is not handed out', plain: 'Your idea was not asked.' };
const NOT_SENT = { code: 'start_talk_answers_not_sent', tech: 'the answers are not handed out', plain: 'Your last answers were not sent on.' };
const ready = (id: string, name: string, note?: typeof NOT_ASKED) =>
  ({ project_id: id, name, setup_state: 'ready', state: 'setting_up', machine: 'This laptop', ...(note && { start_note: note }) });
const draft = (name: string, repo_url?: string) => ({ id: 'p9', name, setup_state: 'setting_up', values: { name, repo_url, stage: 'development' } });

async function page(t: TestContext, o: { mode?: 'simple' | 'advanced'; loops?: object[]; drafts?: object[]; idea?: string }) {
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: o.drafts ?? [], choices: { machines: [{ value: 'm1', label: 'This laptop' }] } }));
  m.net.on('GET /api/loops', () => ({ loops: o.loops ?? [] }));
  m.net.on('GET /api/projects/p9/start-talk', () => ({ state: o.idea ? 'waiting' : 'none', idea: o.idea ?? '', answered: [], questions: [], summary: null, failure: null, cost_usd: 0 }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'all' }); show(true); });
  await m.settle();
  return m;
}

const nodes = (m: Mounted) => m.box.all() as Node_[];
const buttons = (m: Mounted, text: string) => nodes(m).filter((n) => n.nodeName === 'BUTTON' && n.textContent === text);
const paragraph = (m: Mounted, text: string) => nodes(m).find((n) => n.nodeName === 'P' && n.textContent.includes(text));
async function goToStart(m: Mounted, at = 0) {
  await act(async () => { await press(buttons(m, 'Go to the Start step')[at]!); });
  await m.settle();
}

for (const mode of ['simple', 'advanced'] as const) {
  test(`${mode}: a page opened anew shows the note above "Start the loop"`, async (t) => {
    const m = await page(t, { mode, loops: [ready('p1', 'Thing', NOT_ASKED)] });
    await goToStart(m);
    const [said, other] = mode === 'simple' ? [NOT_ASKED.plain, NOT_ASKED.tech] : [NOT_ASKED.tech, NOT_ASKED.plain];
    const line = paragraph(m, said)!;
    assert.ok(line);
    assert.ok(!line.textContent.includes(other));
    assert.ok(nodes(m).indexOf(line) < nodes(m).indexOf(buttons(m, 'Start the loop')[0]!));
  });
}

for (const [at, own, others] of [[0, NOT_ASKED, NOT_SENT], [1, NOT_SENT, NOT_ASKED]] as const) {
  test(`two projects ready to start: step ${at + 1} shows only its own note`, async (t) => {
    const m = await page(t, { loops: [ready('p1', 'First', NOT_ASKED), ready('p2', 'Second', NOT_SENT)] });
    await goToStart(m, at);
    assert.ok(paragraph(m, own.plain));
    assert.equal(paragraph(m, others.plain), undefined);
  });
}

test('an entry without a note shows none', async (t) => {
  const m = await page(t, { loops: [ready('p1', 'Thing')] });
  await goToStart(m);
  const section = nodes(m).find((n) => n.nodeName === 'SECTION')!;
  assert.equal(section.textContent, 'StartThe first task starts within a few minutes. You will see it on Now.Start the loop');
});

for (const [shown, o] of [
  ['“A place for my recipes”', { idea: 'A place for my recipes' }],
  ['https://github.com/someone/thing', { repo: 'https://github.com/someone/thing' }],
] as [string, { idea?: string; repo?: string }][]) {
  test(`a draft that has no name of its own is shown as ${shown}`, async (t) => {
    const m = await page(t, { drafts: [draft(DRAFT_NAME, o.repo)], idea: o.idea });
    const line = paragraph(m, 'You are still setting up')!;
    assert.equal(line.textContent, `You are still setting up ${shown}.`);
  });
}
