// Cards on Loops repeat the button that shows the other wording, so it is described by its own card's heading. The
// machines are one read for all cards, so the search for them is announced once, while every card still shows it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, find, json, mount, press } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { Mode } from '../shared/api.ts';
import type { LoopEntry } from '../shared/loops.ts';
import { words } from '../shared/words.ts';

const { LoopsScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { Said, Words } = await import('../web/src/components/Words.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const SEARCHING = 'Looking for your machines…';
const WORDING = /^(Show|Hide) (technical detail|plain wording)$/;

const card = (id: string, over: Partial<LoopEntry> = {}): LoopEntry => ({
  project_id: id, name: `Project ${id}`, stage: 'development', setup_state: 'ready', state: 'setting_up', engineers_max: 2, machine: null, reason: words('loop_no_machine'), ...over,
});
const failed = () => json(500, { error: 'The server is busy.', tech: 'database is locked' });
const signIn = (mode: Mode) => setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' });

async function open(t: TestContext, loops: LoopEntry[], mode: Mode, serve: (m: Mounted) => void, held = false) {
  const router = createMemoryRouter([{ path: '/loops', element: createElement(LoopsScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const m = await mount(t, () => createElement(RouterProvider, { router }));
  m.net.on('GET /api/loops', () => ({ loops }));
  serve(m);
  await act(async () => { signIn(mode); await router.navigate('/loops'); });
  // `settle` waits for every answer, so a held one is waited past with a short timer.
  if (held) await act(() => new Promise<void>((done) => setTimeout(done, 50)));
  else await m.settle();
  const of = (p: string) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === `loop-${p}`)!;
  return Object.assign(m, { of });
}

const all = (box: Node_) => box.all() as Node_[];
const wordingButtons = (box: Node_) => all(box).filter((n) => n.nodeName === 'BUTTON' && WORDING.test(n.textContent));

for (const mode of ['simple', 'advanced'] as const) {
  const [shown, hidden] = mode === 'simple' ? ['Show technical detail', 'Hide technical detail'] : ['Show plain wording', 'Hide plain wording'];

  test(`${mode}: every wording button in a card is described by that card's heading, before and after a press`, async (t) => {
    const loops = [
      card('ramp', { state: 'running', machine: 'This laptop', reason: words('loop_running'), ramp: { ...words('loop_running'), code: 'ramp_growing' } }),
      card('stop', { state: 'stopped', machine: 'This laptop', reason: words('loop_stopped_owner') }),
      card('bare'),
    ];
    const m = await open(t, loops, mode, (m) => {
      m.net.on('GET /api/projects', failed);
      m.net.on('GET /api/projects/bare/loops', failed);
    });
    // The gradual start and the reason; the reason alone; the reason, the other loops unread and the machines unread.
    const expected: Record<string, number> = { ramp: 2, stop: 1, bare: 3 };
    for (const loop of loops) {
      const id = `loop-${loop.project_id}`;
      const box = m.of(loop.project_id);
      assert.equal(find(box, (n) => n.attributes.id === id)!.textContent, loop.name);
      const buttons = wordingButtons(box);
      assert.equal(buttons.length, expected[loop.project_id], m.view());
      for (const b of buttons) {
        for (const words of [shown, hidden]) {
          assert.equal(b.textContent, words);
          assert.equal(b.attributes['aria-describedby'], id, `${loop.project_id}: ${words}`);
          assert.ok(!('aria-label' in b.attributes) && !('aria-labelledby' in b.attributes), words);
          if (words === shown) await press(b);
        }
      }
    }
  });

  for (const [name, loops, first] of [
    ['the first card', [card('p1'), card('p2'), card('p3')], 'p1'],
    ['the first card without a machine', [card('p0', { machine: 'This laptop' }), card('p1'), card('p2'), card('p3')], 'p1'],
  ] as const) {
    test(`${mode}: the search for the machines is shown in every card without one and announced only by ${name}`, async (t) => {
      let answer = () => {};
      t.after(() => answer());
      const m = await open(t, [...loops], mode, (m) => {
        m.net.on('GET /api/projects', () => new Promise<object>((done) => { answer = () => done({ projects: [], choices: { machines: [] } }); }));
      }, true);
      const line = (p: string) => all(m.of(p)).find((n) => n.nodeName === 'P' && n.textContent === SEARCHING);
      for (const p of ['p1', 'p2', 'p3']) assert.ok(line(p), m.view());
      const announced = all(m.box).filter((n) => n.attributes.role === 'status' && n.textContent.includes(SEARCHING));
      assert.equal(announced.length, 1, m.view());
      assert.equal(announced[0], line(first), m.view());
    });
  }

  test(`${mode}: without 'about' the wording button has no description`, async (t) => {
    const wording = { tech: 'database is locked', plain: 'The server is busy.' };
    const m = await mount(t, () => createElement('div', null, createElement(Words, wording), createElement(Words, { t: words('loop_no_machine') }), createElement(Said, wording)));
    await act(async () => { signIn(mode); });
    const buttons = wordingButtons(m.box);
    assert.equal(buttons.length, 3, m.view());
    for (const b of buttons) assert.ok(!('aria-describedby' in b.attributes), b.textContent);
  });
}
