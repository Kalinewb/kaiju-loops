// "Reading the project" and "What I suggest" on Add a project, with stubbed answers: nothing is asked without an address,
// one press sends one request, every state speaks the mode's wording, and each suggestion is used with one press and Undo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const CHECKS = [{ cmd: 'npm test', expect: 'exit0' }, { cmd: 'npm run lint', expect: 'contains:clean' }];
const FOUND = {
  tools: 'TypeScript, Node 24, React', how_to_test: 'The whole suite runs with one command.', release: 'A deploy script.',
  activity: 'Commits every day.', checks: CHECKS, stage: 'maintained', sensitive_areas: ['server/auth.ts'],
};
const readOf = (over: Record<string, unknown> = {}) => ({ state: 'none', found: null, failure: null, cost_usd: 0, ...over });
const WAIT = { code: 'read_wait_machine', tech: 'read queued: machine m1 is asleep', plain: 'Your computer is asleep.' };
const FAILURES = [
  { code: 'read_lost', tech: 'project read lost: lease', plain: 'The computer stopped answering.' },
  { code: 'read_no_code', tech: 'project read job failed: git', plain: 'The code could not be read on the computer.' },
];
const REFUSAL = { error: 'The computer is not connected.', tech: 'project read refused: no machine' };

async function page(t: TestContext, o: { address?: string | null; draft?: boolean; read?: Record<string, unknown>; view?: 'guided' | 'all'; mode?: 'simple' | 'advanced'; unreadable?: boolean; stage?: string; full?: unknown[] } = {}) {
  const values: Record<string, unknown> = { stage: o.stage ?? 'development', ...(o.address === null ? {} : { repo_url: o.address ?? '/srv/recipes' }) };
  const projects = o.draft === false ? [] : [{ id: 'p2', name: '', setup_state: 'setting_up', values }];
  const server = { read: readOf(o.read), full: o.full ?? [] as unknown[], refuse: false, refuseChecks: false, unreadable: o.unreadable ?? false };
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects, choices: { machines: [] } }));
  m.net.on('GET /api/projects/p2/start-talk', () => ({ state: 'none', idea: '', answered: [], questions: [], summary: null, failure: null, cost_usd: 0 }));
  m.net.on('PATCH /api/projects/p2', (b) => {
    Object.assign(values, b);
    return new Response(JSON.stringify({ values: { ...values } }), { status: 200, headers: { 'x-change-id': 'c1' } });
  });
  m.net.on('GET /api/projects/p2/read', () => (server.unreadable ? json(500, { error: 'The server could not do that.' }) : server.read));
  m.net.on('POST /api/projects/p2/read', () => {
    if (server.refuse) return json(409, REFUSAL);
    server.read = readOf({ state: 'waiting', wait: WAIT });
    return server.read;
  });
  m.net.on('GET /api/projects/p2/areas', () => ({ areas: [] }));
  m.net.on('GET /api/projects/p2/checks', () => ({ static: [], full: server.full, timeout_s: 600 }));
  m.net.on('PATCH /api/projects/p2/checks', (b) => {
    if (server.refuseChecks) return json(400, { error: 'Those checks cannot be used.', tech: 'checks refused' });
    server.full = b.full;
    return new Response(JSON.stringify({ static: [], full: server.full, timeout_s: 600 }), { status: 200, headers: { 'x-change-id': 'c2' } });
  });
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: o.view ?? 'all' }); show(true); });
  await m.settle();
  /** The machine moves the reading on, and the 'loops' topic announces it. */
  const becomes = async (over: Record<string, unknown>) => {
    server.read = readOf(over);
    await act(async () => markStale('loops'));
    await m.settle();
  };
  return Object.assign(m, { server, becomes });
}

const all = (m: Mounted) => m.box.all() as Node_[];
const section = (m: Mounted) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === 'read-project');
const said = (m: Mounted) => section(m)!.textContent;
const button = (m: Mounted, label: string) => byText(section(m)!, 'button', label);
const click = async (m: Mounted, label: string) => { await press(button(m, label)); await m.settle(); };
const withRole = (m: Mounted, role: string) => (section(m)!.all() as Node_[]).filter((n) => n.attributes.role === role);
const focused = (m: Mounted) => (m.box.ownerDocument as any).activeElement as Node_;
const heading = (m: Mounted) => byText(m.box, 'h2', 'Reading the project')!;
const sends = (m: Mounted, method: string, path: string) => m.net.sent.filter((s) => s.method === method && s.path === path);
const inUse = (m: Mounted) => (section(m)!.all() as Node_[]).filter((n) => n.nodeName === 'SPAN' && n.textContent === 'In use').length;
const noDialog = (m: Mounted) => assert.equal(dialogs(m.box).length, 0);
/** The other wording opens beside the one shown. */
async function otherOpens(m: Mounted, within: Node_, mode: 'simple' | 'advanced', other: string) {
  await press(byText(within, 'button', mode === 'simple' ? 'Show technical detail' : 'Show plain wording'));
  assert.ok(within.textContent.includes(other), other);
}

for (const [name, o] of [['no draft', { draft: false }], ['a draft with no address', { address: null }]] as const) {
  test(`${name}: nothing is drawn and nothing is asked`, async (t) => {
    const m = await page(t, o);
    assert.ok(!section(m));
    assert.deepEqual(m.net.sent.filter((s) => s.path.endsWith('/read') || s.path.endsWith('/checks')), []);
    noDialog(m);
  });
}

test('two quick presses send one request, and the wait is said', async (t) => {
  const m = await page(t);
  assert.match(said(m), /A computer reads the code and suggests how to set it up\. Nothing is changed or started\./);
  await act(async () => { const b = button(m, 'Read the project')!; props(b).onClick(); props(b).onClick(); });
  await m.settle();
  assert.equal(sends(m, 'POST', '/api/projects/p2/read').length, 1);
  assert.ok(said(m).includes(WAIT.plain));
  assert.ok(button(m, 'Ask again'));
  noDialog(m);
});

for (const mode of ['simple', 'advanced'] as const) {
  const other = mode === 'simple' ? 'tech' : 'plain';
  const own = mode === 'simple' ? 'plain' : 'tech';

  test(`${mode}: the wait and the reading are statuses in the mode's wording`, async (t) => {
    const m = await page(t, { mode, read: { state: 'waiting', wait: WAIT } });
    const [status] = withRole(m, 'status');
    assert.ok(status!.textContent.includes(WAIT[own]));
    await otherOpens(m, status!, mode, WAIT[other]);
    await click(m, 'Ask again');
    assert.equal(sends(m, 'POST', '/api/projects/p2/read').length, 1);
    await m.becomes({ state: 'reading' });
    assert.deepEqual(withRole(m, 'status').map((n) => n.textContent), ['Reading the code']);
    assert.ok(!button(m, 'Ask again'));
    noDialog(m);
  });

  for (const failure of FAILURES) {
    test(`${mode}: ${failure.code} gives its words and Try again`, async (t) => {
      const m = await page(t, { mode, read: { state: 'failed', failure } });
      const [status] = withRole(m, 'status');
      assert.ok(status!.textContent.includes(failure[own]));
      await otherOpens(m, status!, mode, failure[other]);
      await click(m, 'Try again');
      assert.equal(sends(m, 'POST', '/api/projects/p2/read').length, 1);
      noDialog(m);
    });
  }

  test(`${mode}: a refused press is an alert beside the button`, async (t) => {
    const m = await page(t, { mode });
    m.server.refuse = true;
    await click(m, 'Read the project');
    const [alert] = withRole(m, 'alert');
    const words = { plain: REFUSAL.error, tech: REFUSAL.tech };
    assert.ok(alert!.textContent.includes(words[own]));
    await otherOpens(m, alert!, mode, words[other]);
    assert.ok(button(m, 'Read the project'));
    noDialog(m);
  });
}

test('a reading that cannot be loaded is a status with Load again', async (t) => {
  const m = await page(t, { unreadable: true });
  assert.match(withRole(m, 'status')[0]!.textContent, /could not be loaded\. The server could not do that\./);
  assert.deepEqual(withRole(m, 'alert'), []);
  m.server.unreadable = false;
  await click(m, 'Load again');
  assert.ok(button(m, 'Read the project'));
});

for (const view of ['guided', 'all'] as const) {
  test(`${view}: the four lines, the cost and the suggestions are shown`, async (t) => {
    const m = await page(t, { view, read: { state: 'done', found: FOUND, cost_usd: 0.03 } });
    for (const words of [
      `Language and tools: ${FOUND.tools}`, `How to test it: ${FOUND.how_to_test}`, `How it is released: ${FOUND.release}`,
      `How active it is: ${FOUND.activity}`, 'Cost: $0.03.', 'What I suggest', 'Stage: Maintained', 'How it is tested: 2 checks',
      'These need extra care: 1 file or folder', 'You can change them under "Sensitive areas" on the Checks and approvals page.',
    ]) assert.ok(said(m).includes(words), words);
    assert.ok(button(m, 'Read again'));
    assert.ok(focused(m) !== heading(m), 'opening the page moves nothing');
    await m.becomes({ state: 'done', found: FOUND });
    assert.match(said(m), /No cost was reported\./);
    noDialog(m);
  });
}

test('Use this stage saves only the stage, offers Undo and then says In use', async (t) => {
  const m = await page(t, { read: { state: 'done', found: FOUND } });
  assert.equal(inUse(m), 0);
  await click(m, 'Use this stage');
  assert.deepEqual(sends(m, 'PATCH', '/api/projects/p2').map((s) => s.body), [{ stage: 'maintained' }]);
  assert.ok(byText(m.box, 'button', 'Undo'));
  assert.equal(inUse(m), 1);
  assert.ok(!button(m, 'Use this stage'));
  assert.ok(focused(m).textContent === 'In use', 'the keyboard is not lost');
  noDialog(m);
});

test('Use these tests sends the found checks as full, offers Undo and then says In use', async (t) => {
  const m = await page(t, { read: { state: 'done', found: FOUND } });
  await click(m, 'Use these tests');
  assert.deepEqual(sends(m, 'PATCH', '/api/projects/p2/checks').map((s) => s.body), [{ full: CHECKS }]);
  assert.equal(inUse(m), 1);
  m.net.on('POST /api/undo/c2', () => { m.server.full = []; return {}; });
  await press(byText(m.box, 'button', 'Undo'));
  await act(async () => markStale('loops'));
  await m.settle();
  assert.ok(button(m, 'Use these tests'));
  noDialog(m);
});

test('suggestions already held say In use, and a refused use is shown beside it', async (t) => {
  const held = await page(t, { stage: 'maintained', full: CHECKS, read: { state: 'done', found: FOUND } });
  assert.equal(inUse(held), 2);
  const m = await page(t, { read: { state: 'done', found: FOUND } });
  m.server.refuseChecks = true;
  await click(m, 'Use these tests');
  assert.match(withRole(m, 'alert')[0]!.textContent, /Those checks cannot be used\./);
  assert.ok(button(m, 'Use these tests'));
  noDialog(m);
});

for (const mode of ['simple', 'advanced'] as const) {
  test(`${mode}: the commands are ${mode === 'simple' ? 'not listed' : 'each listed'}`, async (t) => {
    const m = await page(t, { mode, read: { state: 'done', found: FOUND } });
    for (const { cmd } of CHECKS) assert.equal(said(m).includes(cmd), mode === 'advanced', cmd);
  });
}

test('a result that was waited for takes the keyboard to its heading', async (t) => {
  const m = await page(t);
  await click(m, 'Read the project');
  await m.becomes({ state: 'reading' });
  (all(m).find((n) => n.nodeName === 'BUTTON') as any).focus();
  await m.becomes({ state: 'done', found: FOUND });
  assert.ok(focused(m) === heading(m));
  noDialog(m);
});

test('a result that arrives while a field is typed in moves nothing', async (t) => {
  const m = await page(t, { read: { state: 'reading' } });
  const box = find(m.box, (n) => n.nodeName === 'TEXTAREA')!;
  (box as any).focus();
  await m.becomes({ state: 'done', found: FOUND });
  assert.ok(focused(m) === box);
});
