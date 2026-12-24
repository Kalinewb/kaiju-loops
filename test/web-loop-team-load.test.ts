// The line under "Who is in this loop": where it stands, its wording in each mode, and that it follows the tasks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, eventSources, find, mount, press, props } from './helpers/web-harness.ts';

const { LoopScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { openStream } = await import('../web/src/lib/stream.ts');

const person = (o: Record<string, unknown>) => ({
  id: 'x', template: 'custom', name: 'X', jobLine: 'Does things.', instructions: '', may: 'read', runs: 'on_ask', runsArg: null,
  providerId: null, modelTier: 'standard', modelId: null, effort: 'medium', spendShare: 5, count: 1, working: true, sort: 1, ...o,
});
const PEOPLE = [
  person({ id: 'a1', template: 'reviewer', name: 'Reviewer', jobLine: 'Reads every change before it merges.', runs: 'every_change', modelTier: 'strong', modelId: 'opus-test-model', spendShare: 10, sort: 1 }),
  person({ id: 'a2', name: 'Engineer', jobLine: 'Builds one task each.', runs: 'every_n_merges', runsArg: 5, count: 6, sort: 2 }),
  person({ id: 'a3', template: 'lead', name: 'Lead', jobLine: 'Decides who works on what.', runs: 'every_minutes', runsArg: 10, modelTier: 'small', spendShare: 2, count: 1, sort: 3 }),
];
const LOAD = [{ tech: 'engineers at work: 1 of 6', plain: 'Engineers at work: 1 of 6.' }, { tech: 'Ada: look-around job leased', plain: 'Ada is looking around for something to report.' }];

async function loop(t: TestContext, o: { load?: typeof LOAD; mode?: 'simple' | 'advanced' } = {}) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/projects/:project/loop', element: createElement(Fragment, null, createElement(LoopScreen), createElement(ToastHost)) }], { initialEntries: ['/projects/p1/loop'] });
  const m = await mount(t, () => createElement(Later));
  const answer = { load: o.load };
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: PEOPLE, choices: { providers: [] }, ...(answer.load && { load: answer.load }) }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'guided' }); show(true); });
  openStream();
  await m.settle();
  const tell = async (topic: string) => { await act(async () => { eventSources[0]!.onmessage!({ data: JSON.stringify({ topic }) }); }); await m.settle(); };
  return { ...m, answer, tell };
}

test('the line stands between the heading and the first card, in the wording of the mode', async (t) => {
  for (const mode of ['simple', 'advanced'] as const) {
    const m = await loop(t, { load: LOAD, mode });
    const v = m.view();
    const line = mode === 'simple' ? `${LOAD[0]!.plain} ${LOAD[1]!.plain}` : `${LOAD[0]!.tech} · ${LOAD[1]!.tech}`;
    assert.ok(v.includes(`Who is in this loop${line}Reviewer`), mode);
  }
});

test('without load, or with an empty list, nothing is drawn', async (t) => {
  for (const load of [undefined, []]) {
    const m = await loop(t, { load });
    assert.ok(m.view().includes('Who is in this loopReviewer'));
  }
});

test('a tasks or machines message reads the line again', async (t) => {
  const m = await loop(t, { load: LOAD });
  for (const [topic, plain] of [['tasks', 'Engineers at work: 2 of 6.'], ['machines', 'Engineers at work: 3 of 6.']] as const) {
    m.answer.load = [{ tech: 't', plain }];
    await m.tell(topic);
    assert.ok(m.view().includes(plain), topic);
  }
});

test('what is typed in an open Change form stays when the line is read again', async (t) => {
  const m = await loop(t, { load: LOAD });
  await press(find(m.box, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === 'Change: Lead')!);
  const input = find(m.box, (n) => n.nodeName === 'INPUT' && props(n).value === 'Lead')!;
  await act(async () => { props(input).onChange({ target: { value: 'Chi' }, currentTarget: { value: 'Chi' } }); });
  m.answer.load = [{ tech: 't', plain: 'Engineers at work: 4 of 6.' }];
  await m.tell('tasks');
  assert.ok(m.view().includes('Engineers at work: 4 of 6.'));
  assert.ok(find(m.box, (n) => n.nodeName === 'INPUT' && props(n).value === 'Chi'), 'still what was typed');
});
