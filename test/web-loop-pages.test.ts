// A project's page is short: its loops and four links. Team, Checks and approvals, Settings and Lessons each hold their own
// sections and lead back (UX: Hick's Law, chunking).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { AppRoutes } = await import('../web/src/app/router.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const STORED = { repo_url: 'https://example.test/app.git', main_branch: 'main', release_branch: null, name: 'App', machine_id: null, stage: 'development', owner_only_paths: [] };
const LOOP = { id: 'p1', project_id: 'p1', name: 'Build', job: 'build', wakes: 'continuous', wakes_arg: null, state: 'stopped', asked: false,
  reason: { code: 'loop_stopped_owner', tech: 'stopped by the owner', plain: 'Stopped by you.' } };
/** What every section reads, by address. */
const READS: Record<string, object> = {
  '/api/projects/p1/rules': { rules: [] },
  '/api/projects/p1/people': { people: [], choices: { providers: [] } },
  '/api/presets': { presets: [] },
  '/api/projects/p1/approvals': { approvals: [] },
  '/api/projects/p1/checks': { static: [], full: [], timeout_s: 600 },
  '/api/projects/p1/areas': { areas: [] },
  '/api/projects/p1/lessons': { lessons: [] },
  '/api/projects': { projects: [{ id: 'p1', setup_state: 'ready', values: STORED }], choices: { machines: [{ value: 'm1', label: 'Laptop' }] } },
  '/api/loops/p1/settings': { values: { preset_id: 'small', goal: 'steady', engineers_max: 2 }, choices: { presets: [{ value: 'small', label: 'Small team' }] } },
};

const PAGES = [
  { path: 'team', link: 'Team', title: 'App · team', headings: ['Who gets what', 'Who is in this loop', 'Your own presets'] },
  { path: 'checks', link: 'Checks and approvals', title: 'App · checks and approvals', headings: ['What waits for your OK', 'How it is tested', 'Sensitive areas', 'Stage and risk'] },
  { path: 'settings', link: 'Settings', title: 'App · settings', headings: ['Preset', 'Goal', 'Pace and limits', 'The project'] },
  { path: 'lessons', link: 'Lessons', title: 'App · lessons', headings: ['Your lessons'] },
];
const MOVED = PAGES.flatMap((p) => p.headings);

async function app(t: TestContext, at = '/loop/p1') {
  let show: (on: boolean) => void = () => {};
  const router = createMemoryRouter([{ path: '*', element: createElement(Fragment, null, createElement(AppRoutes), createElement(ToastHost)) }], { initialEntries: [at] });
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const m = await mount(t, () => createElement(Later));
  m.net.on('GET /api/loops', () => ({ loops: [{ project_id: 'p1', name: 'App', setup_state: 'ready', machine: null }] }));
  m.net.on('GET /api/projects/p1/loops', () => ({ loops: [LOOP] }));
  for (const [url, body] of Object.entries(READS)) m.net.on(`GET ${url}`, () => body);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(true); });
  await m.settle();
  return { ...m, router, at: () => router.state.location.pathname };
}
type M = Awaited<ReturnType<typeof app>>;

const tags = (m: M, name: string) => (m.box.all() as Node_[]).filter((n) => n.nodeName === name);
const h1 = (m: M) => tags(m, 'H1')[0]!.textContent;
const headings = (m: M) => tags(m, 'H2').map((h) => h.textContent);
const link = (m: M, href: string) => tags(m, 'A').find((a) => a.attributes.href === href)!;
const radio = (m: M, value: string) => find(m.box, (n) => n.nodeName === 'INPUT' && props(n).type === 'radio' && props(n).value === value);
const follow = async (m: M, a: Node_) => { await press(a); await m.settle(); };

test('the project page draws none of the moved sections and asks for none of them', async (t) => {
  const m = await app(t);
  assert.equal(h1(m), 'App · loop');
  assert.deepEqual(headings(m), ['Loops']);
  assert.ok(byText(m.box, 'button', 'Start'), 'the loop has its Start');
  assert.ok(link(m, '/now'), 'the way back');
  assert.equal(radio(m, 'guided'), undefined);
  assert.equal(byText(m.box, 'button', 'Add a person'), undefined);
  assert.deepEqual(m.net.sent.map((s) => s.path).filter((p) => p in READS), []);
});

test('the project page has four large links, each with a line saying what is inside', async (t) => {
  const m = await app(t);
  const links = PAGES.map((p) => link(m, `/loop/p1/${p.path}`));
  for (const [i, a] of links.entries()) {
    assert.ok(a, PAGES[i]!.path);
    assert.ok(a.attributes.class!.split(' ').includes('min-h-target'), 'at least 44 px');
    const [title, line, ...more] = a.childNodes.map((c) => (c as Node_).textContent);
    assert.equal(title, PAGES[i]!.link);
    assert.match(line!, /^[A-Z].+\.$/);
    assert.deepEqual(more, []);
  }
});

for (const page of PAGES) {
  test(`the ${page.link} link opens a page with its own sections and a way back`, async (t) => {
    const m = await app(t);
    await follow(m, link(m, `/loop/p1/${page.path}`));
    assert.equal(m.at(), `/loop/p1/${page.path}`);
    assert.equal(h1(m), page.title);
    assert.deepEqual(headings(m), page.headings);
    for (const other of MOVED.filter((h) => !page.headings.includes(h))) assert.equal(headings(m).includes(other), false, other);
    assert.equal(!!radio(m, 'guided'), page.path === 'settings', 'the setup view switch is on Settings only');
    assert.equal(!!byText(m.box, 'button', 'Add a person'), page.path === 'team', '"Add a person" is on Team only');
    const back = link(m, '/loop/p1');
    assert.equal(back.textContent, 'Back to the project');
    await follow(m, back);
    assert.equal(m.at(), '/loop/p1');
    assert.deepEqual(headings(m), ['Loops']);
  });

  test(`${page.link} opens from its own address`, async (t) => {
    const m = await app(t, `/loop/p1/${page.path}`);
    assert.equal(h1(m), page.title);
    assert.deepEqual(headings(m), page.headings);
  });
}

test('"Choose a machine" leads to the machine field on Settings, and the request is used up', async (t) => {
  const m = await app(t);
  await follow(m, byText(m.box, 'button', 'Choose a machine')!);
  assert.equal(m.at(), '/loop/p1/settings');
  const focused = (m.box.ownerDocument as any).activeElement as Node_;
  assert.equal(focused.nodeName, 'SELECT');
  // A reload or a later visit must not move the keyboard again.
  assert.equal(m.router.state.location.state, null);
});
