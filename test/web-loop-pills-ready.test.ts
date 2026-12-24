// The loop pills after setup: a loop that was never started says "ready to start", not "setting up".
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryRouter } from 'react-router-dom';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { createElement, eventSources, find, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { setup } from './helpers/server.ts';
import { joinMachine } from './helpers/engine.ts';
import type { LoopsAnswer } from '../shared/loops.ts';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { ErrorBoundary } = await import('../web/src/app/error-screen.tsx');
const { markStale } = await import('../web/src/lib/resource.ts');
const { openStream } = await import('../web/src/lib/stream.ts');

const loop = (project_id: string, name: string, state: string, code: string) => ({ project_id, name, stage: 'development', setup_state: 'ready', state, engineers_max: 1, machine: null, reason: { code, tech: 'x', plain: 'x' } });

async function bar(t: TestContext, answer: () => object) {
  const m = await mount(t, () => createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: ['/now'] }), children: createElement(ErrorBoundary, { children: createElement(App) }) }));
  m.net.on('GET /api/loops', answer);
  await act(async () => markStale());
  await m.settle();
  return m;
}
const pills = (box: Node_) => (find(box, (n) => n.nodeName === 'HEADER')!.all() as Node_[]).filter((n) => n.nodeName === 'A' && (n.attributes.href ?? '').startsWith('/loop/'));
const words = (box: Node_) => pills(box).map((n) => n.textContent.trim());
const classes = (n: Node_) => (n.attributes.class ?? n.attributes.className ?? '').split(' ');
const dotClasses = (pill: Node_) => classes(find(pill, (n) => n.attributes['aria-hidden'] === 'true')!);
const isFilled = (pill: Node_) => dotClasses(pill).includes('bg-ok');
const isHollow = (pill: Node_) => dotClasses(pill).includes('bg-transparent') && !isFilled(pill);

test('a loop that is set up and was never started says ready to start, with a hollow dot', async (t) => {
  const m = await bar(t, () => ({ loops: [loop('a', 'Notch', 'setting_up', 'loop_stopped_ready')] }));
  assert.deepEqual(words(m.box), ['Notch · ready to start']);
  assert.ok(isHollow(pills(m.box)[0]), 'hollow');
});

test('an unfinished setup keeps setting up, and a stopped loop keeps stopped', async (t) => {
  const m = await bar(t, () => ({ loops: [
    loop('a', 'A', 'setting_up', 'loop_setting_up'),
    loop('b', 'B', 'stopped', 'loop_stopped_ready'),
  ] }));
  assert.deepEqual(words(m.box), ['A · setting up', 'B · stopped']);
  assert.ok(pills(m.box).every(isHollow), 'all hollow');
});

test('against the server the pill says ready to start after Finish and follows Start', async (t) => {
  const s = setup();
  t.after(s.close);
  await s.login();
  const machine = joinMachine(s.db).machine_id;
  const project = async (name: string, ready: boolean): Promise<string> => {
    const made = await s.call('POST', '/api/projects', { name, repo_url: 'https://github.com/example/x.git', machine_id: machine });
    assert.equal(made.status, 201);
    if (ready) assert.equal((await s.call('POST', `/api/projects/${made.json.id}/finish`)).status, 200);
    return made.json.id;
  };
  const ready = await project('Ready', true);
  await project('Draft', false);
  const loops = async (): Promise<LoopsAnswer> => (await s.call('GET', '/api/loops')).json;

  let answer = await loops();
  const m = await bar(t, () => answer);
  assert.deepEqual(words(m.box), ['Ready · ready to start', 'Draft · setting up']);
  assert.ok(pills(m.box).every(isHollow), 'all hollow');

  assert.equal((await s.call('POST', `/api/loops/${ready}/start`)).status, 200);
  answer = await loops();
  openStream();
  await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic: 'loops' }) }); });
  await m.settle();
  assert.deepEqual(words(m.box), ['Ready · running', 'Draft · setting up']);
  assert.ok(isFilled(pills(m.box)[0]), 'filled after Start');
});
