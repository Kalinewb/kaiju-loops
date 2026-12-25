// Loops shows the projects. AI providers and machines have their own pages, reached by two links that say how each
// stands; a card with no machine leads to the machines page with the line for a new computer already open.
import test from 'node:test';
import assert from 'node:assert/strict';
import { StrictMode, act } from 'react';
import type { TestContext } from 'node:test';
import { createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { LoopEntry } from '../shared/loops.ts';
import type { MachineEntry } from '../shared/machines.ts';
import type { ProviderEntry } from '../shared/providers.ts';
import { words } from '../shared/words.ts';

const { AppRoutes, CATCH_ALL, RouterShell } = await import('../web/src/app/router.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const LINE = 'The line to run on the new computer';
const GO = 'Go to "Add a machine"';

const loop: LoopEntry = { project_id: 'p1', name: 'Notch', stage: 'development', setup_state: 'ready', state: 'setting_up', engineers_max: 2, machine: null, reason: words('loop_no_machine') };
const machine = (o: Partial<MachineEntry> = {}): MachineEntry =>
  ({ id: 'm1', name: 'Server', state: 'ready', status: words('machine_ready'), detail: null, runs: [], lastSeenAt: 1, engineerSlots: 1, testSlots: 1, ...o });
const provider = (o: Partial<ProviderEntry> = {}): ProviderEntry =>
  ({ id: 'c', kind: 'claude-code', name: 'Claude', how: 'your Claude plan', connected: true, machines: 1, hasKey: false, usedBy: 0, status: words('provider_connected', { machines: 1 }), note: null, ...o });
const JOINED = () => json(201, { code: 'abc123', expiresAt: Date.now() + 600_000, command: 'join-line', note: 'Run this.' });

interface Opts { loops?: LoopEntry[]; providers?: () => Response | object; machines?: () => Response | object; strict?: boolean }

/** The app's own routes at `at`, against a fake server that has one project with no machine unless said otherwise. */
async function app(t: TestContext, at: string, o: Opts = {}) {
  const router = createMemoryRouter(CATCH_ALL, { initialEntries: ['/elsewhere'] });
  const shell = () => createElement(RouterShell, { router, children: createElement(AppRoutes) });
  const m = await mount(t, o.strict ? () => createElement(StrictMode, null, shell()) : shell);
  m.net.on('GET /api/loops', () => ({ loops: o.loops ?? [loop] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('GET /api/providers', o.providers ?? (() => ({ providers: [provider()], people: 1 })));
  m.net.on('GET /api/machines', o.machines ?? (() => ({ machines: [machine()] })));
  m.net.on('POST /api/machines/join-code', JOINED);
  const go = async (to: string | number) => { await act(async () => { await router.navigate(to as string); }); await m.settle(); };
  await act(async () => { setMe({ user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'all' }); });
  await go(at);
  return Object.assign(m, { go, path: () => router.state.location.pathname });
}

const all = (m: Mounted, tag: string) => (m.box.all() as Node_[]).filter((n) => n.nodeName === tag);
const link = (m: Mounted, to: string) => all(m, 'A').find((n) => n.attributes.href === to)!;
const headings = (m: Mounted, tag: string) => all(m, tag).map((n) => n.textContent);
const follow = async (m: Mounted, to: string) => { await press(link(m, to)); await m.settle(); };
const line = (m: Mounted) => find(m.box as Node_, (n) => n.nodeName === 'INPUT' && n.attributes['aria-label'] === LINE);
const codes = (m: Mounted) => m.net.sent.filter((s) => s.method === 'POST' && s.path === '/api/machines/join-code').length;
const active = () => (globalThis as any).document.activeElement;

for (const [name, loops] of [['with a project', [loop]], ['with no project', []]] as const) {
  test(`Loops ${name} draws neither section and links to both pages`, async (t) => {
    const m = await app(t, '/loops', { loops: [...loops] });
    assert.ok(!headings(m, 'H2').includes('AI providers'), m.view());
    assert.ok(!m.view().includes('Where the loops run.'), m.view());
    assert.equal(link(m, '/loops/providers').textContent, 'AI providers1 AI provider. Nothing needs attention.');
    assert.equal(link(m, '/loops/machines').textContent, 'Machines1 machine. Nothing needs attention.');
    for (const to of ['/loops/providers', '/loops/machines']) assert.match(link(m, to).attributes.class ?? '', /\bmin-h-target\b/);
    assert.ok(byText(m.box as Node_, 'a', 'Add a project'));
  });
}

test('each link opens its own page with its one section and the way back', async (t) => {
  const m = await app(t, '/loops');
  for (const [to, title, section, other] of [
    ['/loops/providers', 'AI providers', 'AI providers', 'Where the loops run.'],
    ['/loops/machines', 'Machines', 'Where the loops run.', 'AI providers'],
  ] as const) {
    await follow(m, to);
    assert.equal(m.path(), to);
    assert.deepEqual(headings(m, 'H1'), [title]);
    assert.ok(headings(m, 'H2').includes(section), m.view());
    assert.ok(!headings(m, 'H2').includes(other), m.view());
    assert.ok(!m.view().includes('Notch'), 'no project card here');
    const back = byText(m.box as Node_, 'a', 'Back to Loops')!;
    assert.equal(back.attributes.href, '/loops');
    assert.match(back.attributes.class ?? '', /\bmin-h-target\b/);
    await follow(m, '/loops');
    assert.equal(m.path(), '/loops');
    assert.ok(m.view().includes('Notch'), m.view());
  }
  assert.equal(codes(m), 0);
});

test('the lines say how many there are and how many need attention', async (t) => {
  const m = await app(t, '/loops', {
    providers: () => ({
      providers: [provider(), provider({ id: 'a', connected: false }), provider({ id: 'b', status: words('provider_needs_model') })], people: 1,
    }),
    machines: () => ({
      machines: [machine(), machine({ id: 'm2', state: 'asleep' }), machine({ id: 'm3', state: 'offline' })],
    }),
  });
  assert.ok(link(m, '/loops/providers').textContent.endsWith('3 AI providers. 2 need attention.'), m.view());
  assert.ok(link(m, '/loops/machines').textContent.endsWith('3 machines. 1 needs attention.'), m.view());
});

for (const [name, o] of [
  ['an older version', { outdated: words('machine_outdated') }],
  ['nothing keeping the AI in', { limits: words('machine_sandbox_open') }],
  ['files it could not clear away', { leftovers: words('machine_leftovers', { count: 1 }) }],
] as const) {
  test(`a computer with ${name} needs attention`, async (t) => {
    const m = await app(t, '/loops', { machines: () => ({ machines: [machine(o)] }) });
    assert.ok(link(m, '/loops/machines').textContent.endsWith('1 machine. 1 needs attention.'), m.view());
  });
}

test('with none, and when a list cannot be read, the line says so', async (t) => {
  const none = await app(t, '/loops', { providers: () => ({ providers: [], people: 0 }), machines: () => ({ machines: [] }) });
  assert.equal(link(none, '/loops/providers').textContent, 'AI providersNone yet.');
  assert.equal(link(none, '/loops/machines').textContent, 'MachinesNone yet.');
  const failed = () => json(500, { error: 'The server is busy.' });
  const m = await app(t, '/loops', { providers: failed, machines: failed });
  assert.equal(link(m, '/loops/providers').textContent, 'AI providersIt could not be read.');
  assert.equal(link(m, '/loops/machines').textContent, 'MachinesIt could not be read.');
});

for (const strict of [false, true]) {
  test(`Add a machine from a card opens the line with the keyboard in it, once${strict ? ', also when React runs effects twice' : ''}`, async (t) => {
    const m = await app(t, '/loops', { strict });
    await press(byText(m.box as Node_, 'button', GO));
    await m.settle();
    assert.equal(m.path(), '/loops/machines');
    assert.equal(props(line(m)!).value, 'join-line');
    assert.ok(active() === line(m), 'the line has the keyboard');
    assert.equal(codes(m), 1);
    // Back, then forward to the same entry of the history: the page is drawn anew and no second code is made.
    await m.go(-1);
    assert.equal(m.path(), '/loops');
    await m.go(1);
    assert.equal(m.path(), '/loops/machines');
    assert.equal(line(m), undefined);
    assert.equal(codes(m), 1);
  });
}

test('the machines page opened any other way makes no code', async (t) => {
  const m = await app(t, '/loops/machines');
  assert.equal(line(m), undefined);
  assert.equal(codes(m), 0);
});
