// A refusal shown beside its control carries both wordings: adding a machine, changing one, saving an AI provider's
// models, saving the tests, trying two test runs and sending an idea. A mistake found on the page stays one sentence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import type { ReactElement } from 'react';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { Mode } from '../shared/api.ts';
import type { MachineEntry } from '../shared/machines.ts';
import type { ProviderEntry } from '../shared/providers.ts';
import type { InsightsAnswer } from '../shared/insights.ts';

const { Machines } = await import('../web/src/screens/loops/Machines.tsx');
const { ProviderModels } = await import('../web/src/screens/loops/ProviderModels.tsx');
const { Checks } = await import('../web/src/screens/loop/Checks.tsx');
const { InsightsScreen } = await import('../web/src/screens/insights/InsightsScreen.tsx');
const { Ask } = await import('../web/src/screens/now/Ask.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { clearToasts } = await import('../web/src/lib/toast.ts');
const { words } = await import('../shared/words.ts');
const { SLOT_REFUSAL_CODE } = await import('../shared/machines.ts');

const PLAIN = 'That cannot be done while the loop is busy.';
const TECH = 'loop_busy: attempt 7 holds the project row';

const w = (code: string, tech: string, plain: string) => ({ code, tech, plain });
const machine: MachineEntry = { id: 'm1', name: 'Server', state: 'ready', status: w('machine_ready', 'ready', 'Ready for work.'), detail: null, runs: [], lastSeenAt: 1, engineerSlots: 2, testSlots: 1 };
const provider: ProviderEntry = { id: 'p', kind: 'openai-compat', name: 'Router', how: 'OpenAI-compatible address', connected: false, machines: 0, hasKey: true, usedBy: 0, status: w('provider_needs_key', 'no key kept', 'Needs a key.'), note: null };
const CHECKS = { static: [{ cmd: 'npm run lint', expect: 'exit0' }], full: [], timeout_s: 1200 };
const time = { includesAsleep: false, projects: [{ projectId: 'p1', name: 'Notch', note: null, totalMs: 100, phases: [], groups: [{ group: 'tests', ms: 90, share: 0.9 }, { group: 'building', ms: 10, share: 0.1 }] }] };
const EMPTY = { projects: [] };
const INSIGHTS = {
  since: 0, until: 1, asleep: false, jobNames: {},
  data: { merged: EMPTY, share: EMPTY, cost: EMPTY, unmerged: EMPTY, time, perDay: EMPTY, failures: EMPTY, spend: EMPTY },
  testRuns: [{ projectId: 'p1', minutes: 43, samples: 5, machineId: 'm1', machineName: 'Studio', testSlots: 1 }],
} as unknown as InsightsAnswer;

const all = (m: Mounted) => m.box.all() as Node_[];
const active = () => (globalThis as any).document.activeElement;
const dismiss = (n: Node_) => find(n, (b) => b.attributes['aria-label'] === 'Dismiss');
/** The alert beside the control, not a message at the bottom of the screen. */
const inline = (m: Mounted) => all(m).filter((n) => n.attributes.role === 'alert' && !dismiss(n));
const messages = (m: Mounted) => all(m).filter((n) => n.attributes.role === 'alert' && !!dismiss(n));
const wording = (n: Node_) => find(n, (b) => b.nodeName === 'BUTTON' && /^(Show|Hide) /.test(b.textContent));
const other = (n: Node_) => find(n, (b) => 'data-other' in b.attributes);
const click = async (m: Mounted, label: string) => {
  await press(find(m.box, (n) => n.nodeName === 'BUTTON' && (n.attributes['aria-label'] === label || n.textContent.trim() === label)));
  await m.settle();
};
const type = (n: Node_, value: string) => act(async () => { props(n).onChange({ target: { value }, currentTarget: { value } }); });
/** The control under the label with this text. */
function labelled(m: Mounted, label: string) {
  const l = find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent.trim() === label)!;
  return find(m.box, (n) => n.attributes.id === props(l).htmlFor)!;
}
const sent = (m: Mounted) => m.net.sent.filter((s) => s.method !== 'GET');
const kept = (answer: object = {}) => () => new Response(JSON.stringify(answer), { status: 200, headers: { 'x-change-id': 'c1' } });

async function screen(t: TestContext, mode: Mode, element: () => ReactElement, reads: Record<string, object>) {
  clearToasts();
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? element() : null; }
  const m = await mount(t, () => createElement(Fragment, null, createElement(Later), createElement(ToastHost)));
  for (const [path, answer] of Object.entries(reads)) m.net.on(`GET ${path}`, () => answer);
  // The Insights address holds the time it was asked, so it is answered by its start.
  const inner = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => (String(url).startsWith('/api/insights?') ? json(200, INSIGHTS) : inner(url as never, init))) as typeof fetch;
  await act(async () => { setMe({ user: { id: 'u1', name: 'Owner' }, mode, setup: 'guided' }); show(true); });
  await m.settle();
  return m;
}

interface Case {
  name: string; modes: Mode[]; element: () => ReactElement; reads: Record<string, object>; write: string; success: () => Response;
  /** Opens the form and types, where there is one. */
  fill: (m: Mounted) => Promise<void>;
  send: (m: Mounted) => Promise<void>;
  takesKeyboard: boolean;
  typed?: (m: Mounted) => void;
  done: (m: Mounted) => void;
}

const CASES: Case[] = [
  {
    name: 'adding a machine', modes: ['simple', 'advanced'], element: () => createElement(Machines), reads: { '/api/machines': { machines: [] } },
    write: 'POST /api/machines/join-code', success: () => json(201, { code: 'abc', expiresAt: Date.now() + 600_000, command: 'join-line', note: 'Run this on the new computer.' }),
    fill: async () => {}, send: (m) => click(m, 'Add a machine'), takesKeyboard: true,
    done: (m) => assert.ok(m.view().includes('Run this on the new computer.')),
  },
  {
    name: 'changing a machine', modes: ['simple', 'advanced'], element: () => createElement(Machines), reads: { '/api/machines': { machines: [machine] } },
    write: 'PATCH /api/machines/m1', success: kept(),
    fill: async (m) => { await click(m, 'Change Server'); await type(labelled(m, 'Name'), 'Studio'); },
    send: (m) => click(m, 'Save'), takesKeyboard: true,
    typed: (m) => assert.equal(props(labelled(m, 'Name')).value, 'Studio'),
    done: (m) => { assert.ok(m.view().includes('Studio saved.')); assert.ok(m.view().includes('Where the loops run.')); },
  },
  {
    name: 'saving models', modes: ['simple', 'advanced'], element: () => createElement(ProviderModels, { p: provider, reload: () => {} }),
    reads: { '/api/providers/p/models': { models: [{ id: 'tiny', tier: 'small', label: 'tiny' }] } },
    write: 'PUT /api/providers/p/models', success: kept({ note: w('n', 'n', 'Models saved.') }),
    fill: async (m) => { await click(m, 'Models of Router'); await type(labelled(m, 'Model name'), 'bigger'); },
    send: (m) => click(m, 'Save models'), takesKeyboard: true,
    typed: (m) => assert.equal(props(labelled(m, 'Model name')).value, 'bigger'),
    done: (m) => { assert.ok(m.view().includes('Models saved.')); assert.ok(m.view().includes('People who use this AI provider')); },
  },
  {
    // The form of the tests is drawn in Advanced only, so there is no Simple case for it.
    name: 'saving the tests', modes: ['advanced'], element: () => createElement(Checks, { project: 'p1' }), reads: { '/api/projects/p1/checks': CHECKS },
    write: 'PATCH /api/projects/p1/checks', success: kept(CHECKS),
    fill: async (m) => { await click(m, 'Change how it is tested'); await type(labelled(m, 'Quick checks, one command per line'), 'npm run types'); },
    send: (m) => click(m, 'Save'), takesKeyboard: false,
    typed: (m) => assert.equal(props(labelled(m, 'Quick checks, one command per line')).value, 'npm run types'),
    done: (m) => { assert.ok(m.view().includes('How it is tested is saved.')); assert.ok(m.view().includes('Quick checks on every change: 1.')); },
  },
  {
    name: 'trying two test runs', modes: ['simple', 'advanced'], element: () => createElement(InsightsScreen), reads: {},
    write: 'PATCH /api/machines/m1', success: kept(),
    fill: async () => {}, send: (m) => click(m, 'Try two test runs at once'), takesKeyboard: false,
    done: (m) => { assert.ok(m.view().includes('Studio now takes two test runs at once.')); assert.ok(m.view().includes('What stands out')); },
  },
  {
    name: 'sending an idea', modes: ['simple', 'advanced'], element: () => createElement(Ask, { since: 0 }), reads: {},
    write: 'POST /api/ideas', success: kept({ id: 'i1', note: w('n', 'Your idea is saved.', 'Your idea is saved.') }),
    fill: (m) => type(labelled(m, 'Ask, or add an idea…'), 'Add a dark theme'),
    send: async (m) => {
      await act(async () => { props(find(m.box, (n) => n.nodeName === 'FORM')!).onSubmit({ preventDefault() {} }); });
      await m.settle();
    },
    takesKeyboard: false,
    typed: (m) => {
      const input = labelled(m, 'Ask, or add an idea…');
      assert.equal(props(input).value, 'Add a dark theme');
      assert.equal(props(input)['aria-invalid'], true);
      assert.equal(props(input)['aria-describedby'], inline(m)[0]!.attributes.id);
    },
    done: (m) => { assert.ok(m.view().includes('Your idea is saved.')); assert.equal(props(labelled(m, 'Ask, or add an idea…')).value, ''); },
  },
];

/** The mode's own wording first, the other after one press. */
async function both(box: () => Node_, mode: Mode) {
  const [first, second] = mode === 'simple' ? [PLAIN, TECH] : [TECH, PLAIN];
  const label = mode === 'simple' ? 'Show technical detail' : 'Show plain wording';
  assert.equal(wording(box())?.textContent, label);
  assert.equal(box().textContent.replace(label, '').replace(/×$/, ''), first);
  await press(wording(box()));
  assert.equal(other(box())?.textContent, second);
}

for (const c of CASES) {
  for (const mode of c.modes) {
    test(`${c.name}, ${mode}: a refusal carries both wordings, keeps what was typed and goes on success`, async (t) => {
      const m = await screen(t, mode, c.element, c.reads);
      let answer: () => Response = () => json(409, { error: PLAIN, tech: TECH });
      m.net.on(c.write, () => answer());
      await c.fill(m);
      await c.send(m);
      assert.equal(sent(m).length, 1);
      assert.equal(inline(m).length, 1);
      const alert = () => inline(m)[0]!;
      if (c.takesKeyboard) assert.ok(active() === alert(), 'the alert has the keyboard');
      await both(alert, mode);
      assert.ok(alert().contains(active()), 'the keyboard stays inside the alert');
      c.typed?.(m);
      if (c.name === 'trying two test runs') {
        assert.equal(messages(m).length, 1, 'also said as a message');
        await both(() => messages(m)[0]!, mode);
      }
      answer = c.success;
      await c.send(m);
      assert.equal(inline(m).length, 0);
      c.done(m);
    });
  }

  test(`${c.name}: a refusal without a technical text is one sentence`, async (t) => {
    const m = await screen(t, c.modes[0]!, c.element, c.reads);
    m.net.on(c.write, () => json(409, { error: PLAIN }));
    await c.fill(m);
    await c.send(m);
    assert.equal(inline(m)[0]!.textContent, PLAIN);
    assert.equal(wording(inline(m)[0]!), undefined);
  });
}

test('slot numbers and minutes that are wrong on the page are one sentence and send nothing', async (t) => {
  for (const [label, code] of [['Tasks at once', SLOT_REFUSAL_CODE.engineer_slots], ['Test runs at once', SLOT_REFUSAL_CODE.test_slots]] as const) {
    await t.test(label, async (t) => {
      const m = await screen(t, 'advanced', () => createElement(Machines), { '/api/machines': { machines: [machine] } });
      await click(m, 'Change Server');
      await type(labelled(m, label), '-1');
      await click(m, 'Save');
      assert.equal(inline(m)[0]!.textContent, words(code).plain);
      assert.equal(wording(inline(m)[0]!), undefined);
      assert.ok(active() === inline(m)[0], 'the alert has the keyboard');
      assert.equal(sent(m).length, 0);
    });
  }
  await t.test('minutes', async (t) => {
    const m = await screen(t, 'advanced', () => createElement(Checks, { project: 'p1' }), { '/api/projects/p1/checks': CHECKS });
    await click(m, 'Change how it is tested');
    await type(labelled(m, 'A test run stops after (minutes)'), '0');
    await click(m, 'Save');
    assert.equal(inline(m)[0]!.textContent, 'The time limit must be a whole number of minutes from 1 to 360. Nothing was changed.');
    assert.equal(wording(inline(m)[0]!), undefined);
    assert.equal(sent(m).length, 0);
  });
});
