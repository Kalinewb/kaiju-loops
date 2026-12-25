// Loops, "AI providers": the forms say where a saved key will go before saving, send one request for two presses, and
// keep both wordings of a refusal. So does the card whose machines cannot be read. The key here is fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { ProviderEntry } from '../shared/providers.ts';
import type { LoopEntry } from '../shared/loops.ts';
import { words } from '../shared/words.ts';

const { LoopsScreen, ProvidersScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const KEY = 'sk-test-xyz';
const OLD = 'https://router.example/v1';
const NEW = 'https://other.example/v1';
const MOVES = 'When you save, its saved key is sent to the new address from then on.';
const PLAIN = 'That did not work. Try again.';
const TECH = 'provider row 7 is locked';
const w = (code: string, tech: string, plain: string) => ({ code, tech, plain });
const provider = (o: Partial<ProviderEntry> = {}): ProviderEntry => ({
  id: 'or1', kind: 'openai-compat', name: 'Router', how: OLD, connected: false, machines: 0, hasKey: false, usedBy: 0,
  status: w('provider_needs_key', 'no key kept', 'Needs a key.'), note: null, ...o,
});

async function screen(t: TestContext, row: ProviderEntry = provider(), mode: 'simple' | 'advanced' = 'simple', serve?: (m: Mounted) => void, at = '/loops/providers') {
  const router = createMemoryRouter([{ path: '/loops', element: createElement(LoopsScreen) }, { path: '/loops/providers', element: createElement(ProvidersScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode, setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  m.net.on('GET /api/loops', () => ({ loops: [] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('GET /api/machines', () => ({ machines: [] }));
  m.net.on('GET /api/providers', () => ({ providers: [row], people: 1 }));
  serve?.(m);
  await act(async () => { await router.navigate(at); });
  await m.settle();
  return m;
}

const box = (m: Mounted) => m.box as Node_;
const button = (m: Mounted, label: string) => byText(box(m), 'button', label);
const input = (m: Mounted, name: string) => {
  const label = find(box(m), (n) => n.nodeName === 'LABEL' && n.textContent.trim() === name)!;
  return find(box(m), (n) => n.nodeName === 'INPUT' && props(n).id === props(label).htmlFor)!;
};
const type = (m: Mounted, name: string, value: string) => act(async () => { props(input(m, name)).onChange({ target: { value }, currentTarget: { value } }); });
const click = async (m: Mounted, label: string) => { await press(button(m, label)); await m.settle(); };
const sent = (m: Mounted) => m.net.sent.filter((s) => s.method !== 'GET' && s.path.startsWith('/api/providers'));
const alert = (m: Mounted) => find(box(m), (n) => n.attributes.role === 'alert' && n.textContent !== '');
const statuses = (m: Mounted) => (box(m).all() as Node_[]).filter((n) => n.nodeName === 'P' && n.attributes.role === 'status');
const active = () => (globalThis as any).document.activeElement;

test('the line about the saved key shows only for a different address, and the form sends what it did', async (t) => {
  const m = await screen(t, provider({ hasKey: true }));
  m.net.on('PATCH /api/providers/or1', () => ({ changeId: null, note: w('n', 'n', 'Saved.') }));
  await click(m, 'Change or remove');
  const line = () => statuses(m).map((n) => n.textContent);
  assert.deepEqual(line(), [''], 'the status is there before there is anything to say');
  const status = statuses(m)[0];
  await type(m, 'Name', 'Another name');
  assert.deepEqual(line(), ['']);
  await type(m, 'Address', NEW);
  assert.deepEqual(line(), [MOVES]);
  assert.ok(statuses(m)[0] === status, 'the same element');
  for (const same of ['', '   ', `  ${OLD} `, OLD]) {
    await type(m, 'Address', NEW);
    await type(m, 'Address', same);
    assert.deepEqual(line(), [''], JSON.stringify(same));
  }
  await type(m, 'Address', NEW);
  await click(m, 'Save');
  assert.deepEqual(sent(m), [{ method: 'PATCH', path: '/api/providers/or1', body: { name: 'Another name', base_url: NEW } }]);
});

test('without a saved key a new address says nothing about a key', async (t) => {
  const m = await screen(t);
  await click(m, 'Change or remove');
  await type(m, 'Address', NEW);
  assert.ok(!m.view().includes(MOVES), m.view());
});

/** Each request the forms can have refused: how to get there, the button, and the field whose text must stay. */
interface Case { name: string; route: string; hasKey?: boolean; button: string; field?: [string, string]; ready: (m: Mounted) => Promise<void> }
const fillConnect = async (m: Mounted) => { await click(m, 'Connect'); await type(m, 'Name', 'Local'); await type(m, 'Address', NEW); };
const openChange = async (m: Mounted) => { await click(m, 'Change or remove'); await type(m, 'Name', 'Half typed'); };
const CASES: Case[] = [
  { name: 'adding', route: 'POST /api/providers/connect', button: 'Add', field: ['Name', 'Local'], ready: fillConnect },
  { name: 'changing', route: 'PATCH /api/providers/or1', button: 'Save', field: ['Name', 'Half typed'], ready: openChange },
  { name: 'removing', route: 'DELETE /api/providers/or1', button: 'Remove Router', field: ['Name', 'Half typed'], ready: openChange },
  { name: 'saving a key', route: 'PUT /api/providers/or1/key', button: 'Save key', field: ['Key', KEY], ready: (m) => type(m, 'Key', KEY) },
  { name: 'removing a key', route: 'DELETE /api/providers/or1/key', hasKey: true, button: 'Remove key', ready: async () => {} },
];

test('two presses in the same moment send one request, and after a refusal the button works again', async (t) => {
  for (const c of CASES.filter((c) => ['adding', 'saving a key', 'removing a key'].includes(c.name))) {
    await t.test(c.name, async (t) => {
      const m = await screen(t, provider({ hasKey: c.hasKey }));
      m.net.on(c.route, () => json(409, { error: PLAIN, tech: TECH }));
      await c.ready(m);
      const b = button(m, c.button)!;
      await act(async () => { const e = { preventDefault() {} }; props(b).onClick(e); props(b).onClick(e); });
      await m.settle();
      assert.equal(sent(m).length, 1);
      await click(m, c.button);
      assert.equal(sent(m).length, 2);
    });
  }
});

test('a refusal keeps both wordings: plain first in Simple, technical first in Advanced', async (t) => {
  for (const mode of ['simple', 'advanced'] as const) {
    for (const c of CASES) {
      await t.test(`${mode}, ${c.name}`, async (t) => {
        const m = await screen(t, provider({ hasKey: c.hasKey }), mode);
        m.net.on(c.route, () => json(409, { error: PLAIN, tech: TECH }));
        await c.ready(m);
        await click(m, c.button);
        const [first, other, more] = mode === 'simple' ? [PLAIN, TECH, 'Show technical detail'] : [TECH, PLAIN, 'Show plain wording'];
        assert.equal(alert(m)?.textContent, first + more);
        assert.ok(active() === alert(m), 'the line has the keyboard');
        if (c.field) assert.equal(props(input(m, c.field[0])).value, c.field[1]);
        await press(byText(alert(m)!, 'button', more));
        assert.ok(alert(m)!.textContent.includes(other), alert(m)!.textContent);
        assert.ok(!m.view().includes(KEY), 'the key is in the text');
      });
    }
  }
});

test('a refusal with one wording and a mistake found on the page are one sentence with no button', async (t) => {
  const oneSentence = (m: Mounted, sentence: string) => {
    assert.equal(alert(m)?.textContent, sentence);
    assert.ok(!find(alert(m)!, (n) => n.nodeName === 'BUTTON'), 'no button');
  };
  const m = await screen(t);
  m.net.on('PUT /api/providers/or1/key', () => json(409, { error: PLAIN }));
  await click(m, 'Save key');
  oneSentence(m, 'Type the key first.');
  await type(m, 'Key', KEY);
  await click(m, 'Save key');
  oneSentence(m, PLAIN);

  for (const [opener, submit] of [['Connect', 'Add'], ['Change or remove', 'Save']]) {
    await t.test(opener!, async (t) => {
      const m = await screen(t);
      await click(m, opener!);
      await type(m, 'Name', ' ');
      await click(m, submit!);
      oneSentence(m, 'Give it a name and an address.');
    });
  }
});

test('when the machines cannot be read, the card offers both wordings and Try again reads them', async (t) => {
  const waiting: LoopEntry = { project_id: 'p1', name: 'Notch', stage: 'development', setup_state: 'ready', state: 'setting_up', engineers_max: 2, machine: null, reason: words('loop_no_machine') };
  for (const mode of ['simple', 'advanced'] as const) {
    await t.test(mode, async (t) => {
      let fail = true;
      const m = await screen(t, provider(), mode, (m) => {
        m.net.on('GET /api/loops', () => ({ loops: [waiting] }));
        m.net.on('GET /api/projects', () => (fail ? json(500, { error: PLAIN, tech: TECH }) : { projects: [], choices: { machines: [{ value: 'm1', label: 'This laptop' }] } }));
      }, '/loops');
      const card = () => find(box(m), (n) => n.attributes.role === 'alert' && n.textContent.includes('The machines could not be read.'))!;
      const [first, other, more] = mode === 'simple' ? [PLAIN, TECH, 'Show technical detail'] : [TECH, PLAIN, 'Show plain wording'];
      assert.equal(card().textContent, `The machines could not be read.${first}${more}`);
      await press(byText(card(), 'button', more));
      assert.ok(card().textContent.includes(other), card().textContent);
      fail = false;
      await click(m, 'Try again');
      assert.ok(!m.view().includes('The machines could not be read.'), m.view());
      assert.ok(m.view().includes('This laptop'), m.view());
    });
  }
});
