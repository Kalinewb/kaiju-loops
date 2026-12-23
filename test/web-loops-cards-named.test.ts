// Cards on Loops repeat the same controls, so each control is described by its own card's heading. The machines are one
// read for all cards, so a failed one is announced as an alert once, while every card still shows it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { Mode } from '../shared/api.ts';
import type { LoopEntry } from '../shared/loops.ts';
import { words } from '../shared/words.ts';

const { LoopsScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const UNREAD = 'The machines could not be read.';
const REASON = 'The server is busy.';
const LAPTOP = { value: 'm1', label: 'This laptop' };

const card = (id: string, over: Partial<LoopEntry> = {}): LoopEntry => ({
  project_id: id, name: `Project ${id}`, stage: 'development', setup_state: 'ready', state: 'setting_up', engineers_max: 2, machine: null, reason: words('loop_no_machine'), ...over,
});
const failed = () => json(500, { error: REASON });

async function open(t: TestContext, loops: LoopEntry[], mode: Mode, serve: (m: Mounted) => void) {
  const router = createMemoryRouter([{ path: '/loops', element: createElement(LoopsScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const m = await mount(t, () => createElement(RouterProvider, { router }));
  m.net.on('GET /api/loops', () => ({ loops }));
  serve(m);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }); await router.navigate('/loops'); });
  await m.settle();
  const of = (p: string) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === `loop-${p}`)!;
  return Object.assign(m, { of });
}

const all = (box: Node_) => box.all() as Node_[];
const alerts = (box: Node_) => all(box).filter((n) => n.attributes.role === 'alert' && n.textContent.includes(UNREAD));
const statuses = (box: Node_) => all(box).filter((n) => n.attributes.role === 'status' && n.textContent.includes(UNREAD));
/** The controls of a card, without the button that shows the other wording of a reason: that one is a shared component's. */
const controls = (box: Node_) => all(box).filter((n) => ['BUTTON', 'A', 'SELECT'].includes(n.nodeName) && !/^Show (technical detail|plain wording)$/.test(n.textContent));
/** What a control is called: a list by its label, the rest by their words. */
const named = (box: Node_, n: Node_) => (n.nodeName === 'SELECT' ? find(box, (l) => l.nodeName === 'LABEL' && l.attributes.for === n.attributes.id)!.textContent : n.textContent);

for (const mode of ['simple', 'advanced'] as const) {
  test(`${mode}: a failed read of the machines is one alert, in the first card, and every card shows it`, async (t) => {
    const ids = ['p1', 'p2', 'p3'];
    const m = await open(t, ids.map((p) => card(p)), mode, (m) => m.net.on('GET /api/projects', failed));
    assert.equal(alerts(m.box).length, 1, m.view());
    assert.equal(alerts(m.of('p1')).length, 1, m.view());
    assert.equal(statuses(m.of('p2')).length, 1, m.view());
    assert.equal(statuses(m.of('p3')).length, 1, m.view());
    for (const p of ids) {
      for (const line of [UNREAD, REASON]) assert.ok(m.of(p).textContent.includes(line), m.view());
      assert.ok(byText(m.of(p), 'button', 'Try again'), m.view());
    }
  });

  test(`${mode}: the alert is in the first card that has no machine`, async (t) => {
    const m = await open(t, [card('p1', { machine: 'This laptop' }), card('p2'), card('p3')], mode, (m) => m.net.on('GET /api/projects', failed));
    assert.equal(alerts(m.box).length, 1, m.view());
    assert.equal(alerts(m.of('p2')).length, 1, m.view());
  });

  for (const pressed of ['p1', 'p2', 'p3']) {
    test(`${mode}: Try again in card ${pressed} reads the machines once and clears the line from all cards`, async (t) => {
      let fail = true;
      const m = await open(t, ['p1', 'p2', 'p3'].map((p) => card(p)), mode, (m) => {
        m.net.on('GET /api/projects', () => (fail ? failed() : { projects: [], choices: { machines: [LAPTOP] } }));
      });
      const reads = () => m.net.sent.filter((s) => s.path === '/api/projects').length;
      const before = reads();
      fail = false;
      await press(byText(m.of(pressed), 'button', 'Try again'));
      await m.settle();
      assert.equal(reads(), before + 1);
      assert.ok(!m.view().includes(UNREAD), m.view());
    });
  }

  for (const read of [true, false]) {
    test(`${mode}: with the machines ${read ? 'read' : 'unread'}, every control in a card is described by its own heading and named by the words seen`, async (t) => {
      const loops = [
        card('run', { state: 'running', machine: 'This laptop', reason: words('loop_running') }),
        card('stop', { state: 'stopped', machine: 'This laptop', reason: words('loop_stopped_owner') }),
        card('half', { setup_state: 'setting_up', machine: 'This laptop' }),
        card('bare'),
      ];
      const m = await open(t, loops, mode, (m) => {
        m.net.on('GET /api/projects', () => (read ? { projects: [], choices: { machines: [LAPTOP] } } : failed()));
        // The card without a machine also has its other loops unread, so it can hold two 'Try again' buttons.
        m.net.on('GET /api/projects/bare/loops', failed);
      });
      const expected: Record<string, string[]> = {
        run: ['Stop', 'Open loop'], stop: ['Start', 'Open loop'], half: ['Finish the setup', 'Open loop'],
        bare: ['Try again', read ? 'Runs on' : 'Try again', 'Open loop'],
      };
      for (const loop of loops) {
        const box = m.of(loop.project_id);
        const heading = find(box, (n) => n.attributes.id === `loop-${loop.project_id}`)!;
        assert.equal(heading.nodeName, 'H2');
        assert.equal(heading.textContent, loop.name);
        assert.deepEqual(controls(box).map((c) => named(box, c)), expected[loop.project_id], m.view());
        for (const c of controls(box)) {
          assert.equal(c.attributes['aria-describedby'], `loop-${loop.project_id}`, `${loop.project_id}: ${named(box, c)}`);
          assert.ok(!('aria-label' in c.attributes) && !('aria-labelledby' in c.attributes), named(box, c));
        }
      }
    });
  }
}
