// The forms of AI providers, and "Try two test runs at once", end with a plain reason when no answer comes, instead of
// keeping their button blocked without a word.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { InsightsData } from '../shared/insights.ts';
import type { ProviderEntry } from '../shared/providers.ts';

const { ProvidersScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { InsightsScreen } = await import('../web/src/screens/insights/InsightsScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { SEND_LIMIT_MS } = await import('../web/src/lib/api.ts');
const { connection } = await import('../web/src/lib/connection.ts');
const { setMe } = await import('../web/src/lib/me.ts');
const { refreshAll } = await import('../web/src/lib/resource.ts');

const PLAIN = 'VibMngr did not answer in time. It may still have been done, so look before you do it again.';
const TECH = 'no answer to the request within the time limit of 30 seconds; the server may have processed the request';
const KEY = 'sk-test-xyz';
const LATE = 'This answer came too late.';
const w = (code: string, tech: string, plain: string) => ({ code, tech, plain });
const provider = (o: Partial<ProviderEntry> = {}): ProviderEntry => ({
  id: 'p1', kind: 'openai-compat', name: 'Router', how: 'https://router.example/v1', connected: false, machines: 0, hasKey: false, usedBy: 0,
  status: w('provider_needs_key', 'no key kept', 'Needs a key.'), note: null, ...o,
});
const EMPTY = { projects: [] };
const time = { includesAsleep: false, projects: [{ projectId: 'p1', name: 'Notch', note: null, totalMs: 100, phases: [], groups: [{ group: 'tests', ms: 90, share: 0.9 }] }] };
const data = { merged: EMPTY, share: EMPTY, cost: EMPTY, unmerged: EMPTY, time, perDay: EMPTY, failures: EMPTY, spend: EMPTY } as unknown as InsightsData;
const testRuns = [{ projectId: 'p1', minutes: 43, samples: 5, machineId: 'm1', machineName: 'Studio', testSlots: 1 }];

/** Lets promises and drawing run without moving the clock, which the tests move by hand. */
const flush = async () => { for (let i = 0; i < 20; i++) await act(async () => { await new Promise<void>((r) => setImmediate(r)); }); };

const box = (m: Mounted) => m.box as Node_;
const button = (m: Mounted, label: string) => find(box(m), (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label) ?? byText(box(m), 'button', label);
const tap = async (m: Mounted, label: string) => { await press(button(m, label)); await flush(); };
const control = (m: Mounted, label: string) => {
  const l = find(box(m), (n) => n.nodeName === 'LABEL' && n.textContent.trim() === label)!;
  return find(box(m), (n) => n.attributes.id === props(l).htmlFor)!;
};
const type = (m: Mounted, label: string, value: string) => act(async () => { props(control(m, label)).onChange({ target: { value }, currentTarget: { value } }); });
const value = (m: Mounted, label: string) => props(control(m, label)).value;
const busy = (m: Mounted, label: string) => button(m, label)!.attributes.disabled !== undefined && button(m, label)!.attributes.disabled !== null;

async function mounted(t: TestContext, screen: () => ReturnType<typeof createElement>, path: string, rows: () => ProviderEntry[], reading?: () => void) {
  connection.report(true);
  const router = createMemoryRouter([{ path: '*', element: createElement(screen) }], { initialEntries: [path] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  let wrapped = false;
  const m = await mount(t, () => {
    // The address of the figures carries a time, so it is answered by its start.
    if (!wrapped && reading) {
      const inner = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (!String(url).startsWith('/api/insights?')) return inner(url as never, init);
        reading();
        return new Response(JSON.stringify({ since: 0, until: Date.now(), asleep: false, data, jobNames: {}, testRuns }), { status: 200 });
      }) as typeof fetch;
    }
    wrapped = true;
    return createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost));
  }, { me });
  setMe(me);
  m.net.on('GET /api/loops', () => ({ loops: [] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('GET /api/machines', () => ({ machines: [] }));
  m.net.on('GET /api/providers', () => ({ providers: rows(), people: 1 }));
  m.net.on('GET /api/providers/p1/models', () => ({ models: [{ id: 'tiny', tier: 'small', label: 'tiny' }] }));
  await m.settle();
  await act(async () => refreshAll()); // the first read ran before the answers above were in place
  await m.settle();
  return m;
}
const loops = (t: TestContext, rows: () => ProviderEntry[] = () => [provider()]) => mounted(t, ProvidersScreen, '/loops/providers', rows);

interface Case {
  name: string;
  method: string;
  path: string;
  button: string;
  insights?: boolean;
  row?: Partial<ProviderEntry>;
  /** Opens the form and types in it, before the clock stands still. */
  fill?: (m: Mounted) => Promise<void>;
  /** What must still be there after the limit. */
  kept?: (m: Mounted) => void;
}

const CASES: Case[] = [
  {
    name: 'Add', method: 'POST', path: '/api/providers/connect', button: 'Add',
    fill: async (m) => { await tap(m, 'Connect'); await type(m, 'Name', 'Local'); await type(m, 'Address', 'http://localhost:1'); },
    kept: (m) => { assert.equal(value(m, 'Name'), 'Local'); assert.equal(value(m, 'Address'), 'http://localhost:1'); },
  },
  {
    name: 'saving a change', method: 'PATCH', path: '/api/providers/p1', button: 'Save',
    fill: async (m) => { await tap(m, 'Change or remove Router'); await type(m, 'Name', 'Renamed'); },
    kept: (m) => { assert.equal(value(m, 'Name'), 'Renamed'); assert.equal(value(m, 'Address'), 'https://router.example/v1'); },
  },
  {
    name: 'removing', method: 'DELETE', path: '/api/providers/p1', button: 'Remove Router',
    fill: (m) => tap(m, 'Change or remove Router'),
    kept: (m) => assert.equal(value(m, 'Name'), 'Router'),
  },
  {
    name: 'saving the key', method: 'PUT', path: '/api/providers/p1/key', button: 'Save key for Router',
    fill: async (m) => { await type(m, 'Key', KEY); },
    kept: (m) => assert.equal(value(m, 'Key'), KEY),
  },
  { name: 'removing the key', method: 'DELETE', path: '/api/providers/p1/key', button: 'Remove key for Router', row: { hasKey: true } },
  {
    name: 'saving models', method: 'PUT', path: '/api/providers/p1/models', button: 'Save models',
    fill: async (m) => { await tap(m, 'Models of Router'); await type(m, 'Model name', 'typed-model'); },
    kept: (m) => assert.equal(value(m, 'Model name'), 'typed-model'),
  },
  { name: 'Try two test runs at once', method: 'PATCH', path: '/api/machines/m1', button: 'Try two test runs at once', insights: true },
];

/** Opens the page of a case, fills its form, holds the answer and stops the clock. */
async function start(t: TestContext, c: Case) {
  let figures = 0;
  const m = c.insights ? await mounted(t, InsightsScreen, '/insights', () => [], () => { figures++; }) : await loops(t, () => [provider(c.row)]);
  await c.fill?.(m);
  const answers: ((r: Response) => void)[] = [];
  m.net.on(`${c.method} ${c.path}`, () => new Promise<Response>((r) => { answers.push(r); }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = async (ms: number) => { await act(async () => { t.mock.timers.tick(ms); }); await flush(); };
  const sent = () => m.net.sent.filter((s) => s.method === c.method && s.path === c.path).length;
  /** How often the page's list has been read. */
  const reads = () => (c.insights ? figures : m.net.sent.filter((s) => s.method === 'GET' && s.path === '/api/providers').length);
  return { m, answers, tick, sent, reads };
}

for (const c of CASES) {
  test(`${c.name} without an answer ends with a plain reason, works again and reads the list again`, async (t) => {
    const a = await start(t, c);
    await tap(a.m, c.button);
    assert.equal(a.sent(), 1);
    const before = a.reads();
    await a.tick(SEND_LIMIT_MS - 1);
    assert.ok(busy(a.m, c.button), 'still busy');
    assert.ok(!a.m.view().includes(PLAIN));
    await a.tick(1);
    assert.ok(a.m.view().includes(PLAIN));
    assert.ok(!a.m.view().includes(TECH));
    assert.ok(!a.m.view().includes('Not saved'));
    assert.ok(a.reads() > before, 'the list is read again');
    assert.ok(!busy(a.m, c.button));
    c.kept?.(a.m);
    assert.ok(!a.m.view().includes(KEY), 'the key is in no text');
    await act(async () => setMe({ ...a.m.net.me, mode: 'advanced' }));
    await flush();
    assert.ok(a.m.view().includes(TECH));
    assert.ok(!a.m.view().includes(KEY));
    await tap(a.m, c.button);
    assert.equal(a.sent(), 2, 'a second request is sent');
  });

  test(`${c.name}: an answer after the limit changes nothing`, async (t) => {
    const a = await start(t, c);
    await tap(a.m, c.button);
    await a.tick(SEND_LIMIT_MS);
    await a.tick(100);
    const before = a.m.view();
    const reads = a.reads();
    await act(async () => { a.answers[0]!(new Response(JSON.stringify({ ok: true, note: w('n', 'n', LATE) }), { status: 200, headers: { 'x-change-id': 'c1' } })); });
    await flush();
    await a.tick(100);
    assert.equal(a.m.view(), before, 'no message and no form closed');
    assert.equal(byText(box(a.m), 'button', 'Undo'), undefined);
    assert.equal(a.reads(), reads);
  });
}

test('a key whose save got no answer but was made is dropped from the screen', async (t) => {
  let hasKey = false;
  const m = await loops(t, () => [provider({ hasKey })]);
  m.net.on('PUT /api/providers/p1/key', () => new Promise<Response>(() => {}));
  m.net.on('DELETE /api/providers/p1/key', () => { hasKey = false; return { ok: true, note: w('n', 'n', 'Key removed.') }; });
  await type(m, 'Key', KEY);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = async (ms: number) => { await act(async () => { t.mock.timers.tick(ms); }); await flush(); };
  await tap(m, 'Save key for Router');
  hasKey = true;
  await tick(SEND_LIMIT_MS);
  assert.ok(m.view().includes('A key is saved on this server.'));
  assert.ok(m.view().includes(PLAIN), 'the reason stays beside the saved key');
  await tap(m, 'Remove key for Router');
  await tick(100);
  assert.equal(value(m, 'Key'), '');
});

test('a removal that got no answer but was made hands the keyboard to the heading of the list', async (t) => {
  let rows = [provider()];
  const m = await loops(t, () => rows);
  m.net.on('DELETE /api/providers/p1', () => new Promise<Response>(() => {}));
  await tap(m, 'Change or remove Router');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await tap(m, 'Remove Router');
  rows = [];
  await act(async () => { t.mock.timers.tick(SEND_LIMIT_MS); });
  await flush();
  assert.equal(button(m, 'Remove Router'), undefined);
  const heading = find(box(m), (n) => n.nodeName === 'H2' && n.textContent === 'AI providers');
  assert.ok((globalThis as any).document.activeElement === heading);
});
