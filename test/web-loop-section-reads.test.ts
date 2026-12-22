// Every section of the Loop page says what it is loading or could not read, also when only the newest read failed and the
// old data is still shown.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { LoadState } = await import('../web/src/components/LoadState.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

const WHY = 'The server is away just now.';
const ANSWERS: Record<string, object> = {
  '/api/loops/p1/settings': { values: { preset_id: 'product', goal: 'steady', engineers_max: 2 }, choices: { presets: [{ value: 'product', label: 'Product team' }] } },
  '/api/projects': { projects: [{ id: 'p1', setup_state: 'ready', values: { stage: 'development' } }], choices: { machines: [] } },
  '/api/projects/p1/rules': { rules: [] },
  '/api/projects/p1/approvals': { approvals: ['high_risk'] },
  '/api/projects/p1/checks': { static: [{ cmd: 'npm run lint', expect: 'exit0' }], full: [], timeout_s: 600 },
  '/api/projects/p1/areas': { areas: [{ id: 'a1', name: 'login and tokens', globs: ['src/auth/**'] }] },
  '/api/projects/p1/people': { people: [], choices: { providers: [] } },
};
/** Each section: its address, the name it uses and something only its drawn data shows. */
const SECTIONS = [
  ['/api/loops/p1/settings', 'the settings', 'Product team'],
  ['/api/projects', 'the stage', 'Stage and risk'],
  ['/api/projects/p1/rules', 'the rules', 'Who gets what'],
  ['/api/projects/p1/approvals', 'the approvals', 'What waits for your OK'],
  ['/api/projects/p1/checks', 'the checks', 'How it is tested'],
  ['/api/projects/p1/areas', 'the sensitive areas', 'login and tokens'],
  ['/api/projects/p1/people', 'the people', 'Who is in this loop'],
] as const;
const said = (name: string) => `${name[0]!.toUpperCase()}${name.slice(1)} cannot be read.`;

async function loop(t: TestContext, answer: (url: string) => object | Response | Promise<object | Response>, early?: (box: Node_) => void) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/projects/:project/loop', element: createElement(Fragment, null, createElement(LoopScreen), createElement(ToastHost)) }], { initialEntries: ['/projects/p1/loop'] });
  const m = await mount(t, () => createElement(Later));
  for (const url of Object.keys(ANSWERS)) m.net.on(`GET ${url}`, () => answer(url) as object);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'advanced', setup: 'all' }); show(true); });
  early?.(m.box);
  await m.settle();
  return m;
}
const role = (box: Node_, what: string) => (box.all() as Node_[]).filter((n) => n.attributes.role === what);
const alerts = (box: Node_) => role(box, 'alert').map((n) => n.textContent);

test('while waiting, each section names what it loads', async (t) => {
  let lines: string[] = [];
  await loop(t, (url) => new Promise((done) => setTimeout(() => done(ANSWERS[url]!), 300)),
    (box) => { lines = role(box, 'status').map((n) => n.textContent); });
  for (const [, name] of SECTIONS) assert.ok(lines.includes(`Loading ${name}…`), name);
  assert.equal(lines.includes('Loading…'), false);
});

test('a failed first read names the section and holds the server\'s words', async (t) => {
  const m = await loop(t, () => json(500, { error: WHY }));
  assert.deepEqual(alerts(m.box), SECTIONS.map(([, name]) => `${said(name)}${WHY}Try again`));
});

test('there is no alert when every read succeeds', async (t) => {
  const m = await loop(t, (url) => ANSWERS[url]!);
  assert.deepEqual(alerts(m.box), []);
});

for (const [url, name, kept] of SECTIONS) {
  test(`a failed later read of ${name} keeps the data, says so, and "Try again" clears it`, async (t) => {
    let down = false;
    const m = await loop(t, (u) => (down && u === url ? json(500, { error: WHY }) : ANSWERS[u]!));
    down = true;
    await act(async () => { markStale(); });
    await m.settle();
    assert.deepEqual(alerts(m.box), [`${said(name)}${WHY}Try again`]);
    assert.ok(m.view().includes(kept), 'the kept data stays');
    down = false;
    const reads = () => m.net.sent.filter((s) => s.method === 'GET' && s.path === url).length;
    const before = reads();
    await press(byText(role(m.box, 'alert')[0]!, 'button', 'Try again'));
    await m.settle();
    assert.equal(reads(), before + 1);
    assert.deepEqual(alerts(m.box), []);
    assert.ok(m.view().includes(kept));
  });
}

test('what is being typed stays when a later read fails', async (t) => {
  let down = false;
  const m = await loop(t, (u) => (down && u === '/api/projects/p1/checks' ? json(500, { error: WHY }) : ANSWERS[u]!));
  await press(find(m.box, (n) => n.attributes['aria-label'] === 'Change how it is tested'));
  const area = () => find(m.box, (n) => n.nodeName === 'TEXTAREA')!;
  await act(async () => { props(area()).onChange({ target: { value: 'npm run typed' } }); });
  down = true;
  await act(async () => { markStale(); });
  await m.settle();
  assert.equal(alerts(m.box).length, 1);
  assert.equal(props(area()).value, 'npm run typed');
});

test('a screen that gives no name still says "Loading…"', async (t) => {
  const m = await mount(t, () => createElement(LoadState, { error: null }));
  assert.equal(m.view(), 'Loading…');
});
