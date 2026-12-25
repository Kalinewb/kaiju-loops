// Loops, "Where the loops run.": a computer that runs older code says so on its row and gives the line that updates it.
// The line is shown on the page (no dialog), made once for each press, with Copy (lawsofux.com: one clear next step).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, dialogs, find, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { MachineEntry } from '../shared/machines.ts';
import { words } from '../shared/words.ts';

const { MachinesScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const w = (code: string, tech: string, plain: string) => ({ code, tech, plain });
const OUTDATED = words('machine_outdated', { version: '0.1.0', mark: 'abcdef012345' });
const machine = (o: Partial<MachineEntry> = {}): MachineEntry => ({ id: 'm1', name: 'Laptop', state: 'ready', status: w('machine_ready', 'ready', 'Ready for work.'), detail: null, runs: [], lastSeenAt: 1, engineerSlots: 1, testSlots: 1, ...o });
const COMMAND = 'curl -fsSL http://vibmngr/install-runner.sh | VIBMNGR_JOIN_CODE=vmj_example VIBMNGR_SERVER=http://vibmngr bash';
const LABEL = 'The line to run on Laptop';

async function screen(t: TestContext, o: { machines: MachineEntry[]; mode?: 'simple' | 'advanced'; join?: () => Response | object | Promise<Response | object> }) {
  const router = createMemoryRouter([{ path: '/loops/machines', element: createElement(MachinesScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode: o.mode ?? 'simple', setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  m.net.on('GET /api/loops', () => ({ loops: [] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('GET /api/machines', () => ({ machines: o.machines }));
  m.net.on('POST /api/machines/join-code', o.join ?? (() => json(201, { code: 'vmj_example', expiresAt: Date.now() + 600_000, command: COMMAND, note: 'Run this on the new computer.' })));
  await act(async () => { await router.navigate('/loops/machines'); });
  await m.settle();
  return m;
}
type M = Awaited<ReturnType<typeof screen>>;
const root = (m: M) => m.box as Node_;
const active = () => (globalThis as any).document.activeElement;
const input = (m: M, label: string) => find(root(m), (n) => n.nodeName === 'INPUT' && n.attributes['aria-label'] === label);
const showButton = (m: M) => find(root(m), (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === 'Show the update line for Laptop')!;
const posts = (m: M) => m.net.sent.filter((s) => s.method === 'POST' && s.path === '/api/machines/join-code').length;

test('Simple mode says it plainly and Advanced mode shows the technical wording', async (t) => {
  await t.test('simple', async (t) => {
    const m = await screen(t, { machines: [machine({ outdated: OUTDATED })] });
    assert.ok(m.view().includes(OUTDATED.plain));
    assert.ok(!m.view().includes('abcdef012345'));
    assert.equal(showButton(m).textContent, 'Show the update line');
    assert.equal(input(m, LABEL), undefined, 'no line until it is asked for');
    assert.equal(posts(m), 0);
  });
  await t.test('advanced', async (t) => {
    const m = await screen(t, { machines: [machine({ outdated: OUTDATED })], mode: 'advanced' });
    assert.ok(m.view().includes(OUTDATED.tech));
    assert.ok(showButton(m));
  });
});

test('a computer that is not outdated has no notice and no button', async (t) => {
  const m = await screen(t, { machines: [machine()] });
  assert.ok(!m.view().includes('older version'));
  assert.equal(showButton(m), undefined);
});

test('two quick presses ask once, then the note, the exact line, Copy and the keyboard', async (t) => {
  const written: string[] = [];
  const was = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async (s: string) => { written.push(s); } } } });
  t.after(() => { if (was) Object.defineProperty(globalThis, 'navigator', was); else delete (globalThis as any).navigator; });
  let answer!: (r: Response) => void;
  const m = await screen(t, { machines: [machine({ outdated: OUTDATED })], join: () => new Promise<Response>((done) => { answer = done; }) });
  await press(showButton(m));
  await press(showButton(m));
  assert.equal(posts(m), 1);
  await act(async () => { answer(json(201, { code: 'vmj_example', expiresAt: Date.now() - 1, command: COMMAND, note: 'Run this on the new computer.' })); });
  await m.settle();
  assert.ok(m.view().includes(words('machine_update_note', { machineName: 'Laptop' }).plain));
  assert.ok(!m.view().includes('Run this on the new computer.'), 'not the note for adding one');
  assert.ok(!m.view().includes(words('machine_join_run_out').plain), 'no run-out text: the code is not used');
  const field = input(m, LABEL)!;
  assert.ok(field, 'the line is in a field');
  assert.equal((field as any).value ?? field.attributes.value, COMMAND);
  assert.ok(Object.keys(field.attributes).some((k) => k.toLowerCase() === 'readonly') || (field as any).readOnly === true, 'the field is read-only');
  assert.ok(active() === field, 'the line has the keyboard');
  assert.equal(dialogs(root(m)).length, 0);
  await press(byText(root(m), 'button', 'Copy')); await m.settle();
  assert.deepEqual(written, [COMMAND]);
  assert.match(m.view(), /Copied\./);
  await press(showButton(m)); // the next press is a press of its own
  assert.equal(posts(m), 2);
});

test('a refusal shows both wordings as an alert and takes the keyboard', async (t) => {
  const m = await screen(t, { machines: [machine({ outdated: OUTDATED })], join: () => json(400, { error: 'The line could not be made.', tech: 'join code refused: bad host' }) });
  await press(showButton(m)); await m.settle();
  const alert = find(root(m), (n) => n.attributes.role === 'alert' && n.textContent.includes('The line could not be made.'))!;
  assert.ok(alert, 'a refusal is shown');
  assert.ok(active() === alert, 'the refusal has the keyboard');
  assert.equal(input(m, LABEL), undefined);
  await press(byText(alert, 'button', 'Show technical detail')); await m.settle();
  assert.match(alert.textContent, /join code refused: bad host/);
});

test('Add a machine still works beside it, with its own label', async (t) => {
  const m = await screen(t, { machines: [machine({ outdated: OUTDATED })] });
  await press(showButton(m)); await m.settle();
  await press(byText(root(m), 'button', 'Add a machine')); await m.settle();
  assert.equal(posts(m), 2);
  assert.ok(input(m, LABEL));
  const added = input(m, 'The line to run on the new computer')!;
  assert.ok(active() === added);
  assert.match(m.view(), /Run this on the new computer\./);
  assert.ok(m.view().includes(words('machine_join_lifetime').plain));
});
