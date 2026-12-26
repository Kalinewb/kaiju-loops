// The app shell: the top bar, the View panel (appearance and mode), the Idea and Feedback panels, the phone layout and the login.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { createMemoryRouter } from 'react-router-dom';
import { byText, choose, createElement, dialogs, eventSources, filled, find, fireWindow, json, mount, press, props, resize, store } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { until } from './helpers/settle.ts';
import { assertBefore } from './helpers/text-order.ts';
import type { TestContext } from 'node:test';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { ErrorBoundary } = await import('../web/src/app/error-screen.tsx');
const { page } = await import('./helpers/web-page.ts');

const app = (t: TestContext, opts: Parameters<typeof mount>[2] = {}, at = '/now') =>
  mount(t, () => createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: [at] }), children: createElement(ErrorBoundary, { children: createElement(App) }) }), opts);

const header = (m: Mounted) => find(m.box, (n) => n.nodeName === 'HEADER')!;
const html = () => (page.documentElement as Node_).classes;
const viewButton = (m: Mounted) => find(header(m), (n) => n.nodeName === 'BUTTON' && n.textContent.startsWith('View:'))!;
const toasts = (m: Mounted) => m.view();

test('top bar: wordmark, project, the four tabs in order, and exactly one filled button', async (t) => {
  const m = await app(t);
  const bar = header(m);
  assert.ok(byText(bar, 'a', 'VibMngr'));
  assert.deepEqual((find(bar, (n) => n.nodeName === 'OPTION') as Node_).textContent, 'All projects');
  const tabs = find(bar, (n) => n.attributes['data-nav'] === 'top')!;
  const links = tabs.all().filter((n) => n.nodeName === 'A').map((n) => n.textContent);
  assert.deepEqual(links, ['Now', 'Plan', 'Insights', 'Loops']);
  assert.equal(tabs.all().find((n) => n.attributes['aria-current'] === 'page')?.textContent, 'Now');
  assert.deepEqual(filled(bar).map((n) => n.textContent), ['+ Idea']);
  assert.ok(byText(bar, 'button', 'Feedback'));
  assert.ok(byText(bar, 'button', 'View: Dark · Simple'));
  assertBefore(bar.textContent, 'Insights', '+ Idea');
});

test('the screens say what is missing in the product words, with one filled button', async (t) => {
  const now = await app(t);
  assert.match(now.view(), /No project yet\./);
  const add = byText(now.box, 'a', 'Add a project')!;
  assert.equal(add.attributes.href, '/setup');
  assert.equal(add.attributes['data-variant'], 'filled');
  assert.equal(now.view().includes('Updated'), false, '"Updated … Update now" is for E-ink only');
});

test('each place has its heading and an honest empty state', async (t) => {
  for (const [at, heading, words] of [['/plan', 'Plan', /goals in order/], ['/insights', 'Insights', /Count the hours a machine slept/], ['/loops', 'Loops', /No loops yet\./]] as const) {
    const m = await app(t, {}, at);
    assert.equal(find(m.box, (n) => n.nodeName === 'H1')?.textContent, heading);
    assert.match(m.view(), words);
  }
});

test('setup and loop pages have the Guided / All settings switch, wired to the preference', async (t) => {
  const m = await app(t, { me: { user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' } }, '/loop/notch');
  m.net.on('GET /api/loops', () => ({ loops: [{ project_id: 'notch', name: 'notch' }] }));
  await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic: 'loops' }) }); });
  await m.settle();
  assert.equal(find(m.box, (n) => n.nodeName === 'H1')?.textContent, 'notch · loop');
  await press(find(m.box, (n) => n.nodeName === 'A' && n.attributes.href === '/loop/notch/settings'));
  await m.settle();
  assert.equal(find(m.box, (n) => n.nodeName === 'H1')?.textContent, 'notch · settings');
  assert.ok(byText(m.box, 'label', 'Guided') && byText(m.box, 'label', 'All settings'));
  const all = find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.value === 'all')!;
  await choose(all);
  await m.settle();
  assert.deepEqual(m.net.sent.filter((s) => s.method === 'PATCH').map((s) => s.body), [{ setup: 'all' }]);
  assert.match(m.view(), /Setup now opens as All settings\./);
});

test('View panel: appearance sets the class on <html>, is kept on the device and is the label', async (t) => {
  const m = await app(t);
  assert.ok(html().has('t-dark'), 'opens in Dark');
  await press(viewButton(m));
  assert.equal(dialogs(m.box).length, 1);
  assert.match(m.view(), /Plain words\. Technical detail stays hidden until you ask\./);
  assert.match(m.view(), /Everything: ids, models, commands, logs\./);
  for (const [value, label] of [['light', 'View: Light · Simple'], ['amoled', 'View: AMOLED · Simple'], ['eink', 'View: E-ink · Simple'], ['dark', 'View: Dark · Simple']] as const) {
    await choose(find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.value === value));
    assert.equal(store.get('vibmngr-appearance'), value);
    assert.ok(html().has(`t-${value}`));
    assert.equal([...html()].filter((c) => c.startsWith('t-')).length, 1, 'one appearance class at a time');
    assert.ok(byText(header(m), 'button', label), label);
  }
});

test('View panel: mode is sent, the label follows, and Undo puts the old one back', async (t) => {
  const m = await app(t);
  await press(viewButton(m));
  await choose(find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.value === 'advanced'));
  await m.settle();
  assert.deepEqual(m.net.sent.filter((s) => s.method === 'PATCH').map((s) => [s.path, s.body]), [['/api/me/prefs', { mode: 'advanced' }]]);
  assert.ok(byText(header(m), 'button', 'View: Dark · Advanced'));
  assert.match(toasts(m), /Mode is now Advanced\./);
  await press(byText(m.box, 'button', 'Undo'));
  await m.settle();
  assert.deepEqual(m.net.sent.filter((s) => s.method === 'PATCH').map((s) => s.body), [{ mode: 'advanced' }, { mode: 'simple' }]);
  assert.ok(byText(header(m), 'button', 'View: Dark · Simple'));
  assert.match(toasts(m), /Back to Simple\./);
});

test('View panel: a refused mode change goes back and says why', async (t) => {
  const m = await app(t);
  m.net.on('PATCH /api/me/prefs', () => json(500, { error: 'The settings could not be saved.' }));
  await press(viewButton(m));
  await choose(find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.value === 'advanced'));
  await m.settle();
  assert.ok(byText(header(m), 'button', 'View: Dark · Simple'));
  assert.match(m.view(), /Not saved\. The settings could not be saved\./);
});

test('Idea and Feedback are never open together; Escape closes and the keyboard goes back', async (t) => {
  const m = await app(t);
  const idea = byText(header(m), 'button', '+ Idea')!;
  const feedback = byText(header(m), 'button', 'Feedback')!;
  await press(idea);
  assert.deepEqual(dialogs(m.box).map((d) => d.attributes['aria-label']), ['Idea']);
  assert.ok(byText(m.box, 'label', 'What should be built or fixed?'));
  await press(feedback);
  assert.deepEqual(dialogs(m.box).map((d) => d.attributes['aria-label']), ['Tell the team']);
  assert.match(m.view(), /Good: keep doing this/);
  assert.match(m.view(), /Bad: change this/);
  await press(idea);
  assert.deepEqual(dialogs(m.box).map((d) => d.attributes['aria-label']), ['Idea']);
  await press(viewButton(m));
  assert.equal(dialogs(m.box).length, 1);
  await act(async () => { fireWindow('keydown', { key: 'Escape' }); });
  assert.equal(dialogs(m.box).length, 0);
  assert.ok((page as any).activeElement === viewButton(m), 'the keyboard returns to the control that opened it');
});

test('Idea: the server has no ideas route yet, so it says so and never pretends it saved', async (t) => {
  const m = await app(t);
  await press(byText(header(m), 'button', '+ Idea'));
  const box = find(m.box, (n) => n.nodeName === 'TEXTAREA')!;
  await act(async () => { props(box).onChange({ target: { value: 'Make the board faster' }, currentTarget: box }); });
  const form = find(m.box, (n) => n.nodeName === 'FORM')!;
  await act(async () => { props(form).onSubmit({ preventDefault() {} }); });
  await m.settle();
  assert.deepEqual(m.net.sent.filter((s) => s.method === 'POST').map((s) => [s.path, s.body.text]), [['/api/ideas', 'Make the board faster']]);
  assert.match(m.view(), /This is not built yet\./);
  assert.equal(m.view().includes('Saved.'), false);
});

test('Idea: once the server takes it, the saved words appear', async (t) => {
  const m = await app(t);
  m.net.on('POST /api/ideas', () => json(201, { id: 'i1' }));
  await press(byText(header(m), 'button', '+ Idea'));
  const box = find(m.box, (n) => n.nodeName === 'TEXTAREA')!;
  await act(async () => { props(box).onChange({ target: { value: 'x' }, currentTarget: box }); });
  await act(async () => { props(find(m.box, (n) => n.nodeName === 'FORM')).onSubmit({ preventDefault() {} }); });
  await m.settle();
  assert.match(m.view(), /Saved\. The product manager is shaping it: it gets a size, a risk level and its checks, then joins the queue\./);
});

test('Feedback: Send waits for Good or Bad, and says "not built yet" on a 404', async (t) => {
  const m = await app(t);
  await press(byText(header(m), 'button', 'Feedback'));
  const send = byText(m.box, 'button', 'Send')!;
  assert.ok('disabled' in send.attributes || (send as any).disabled, 'nothing to send before a choice');
  await choose(find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.value === 'bad'));
  await act(async () => { props(find(m.box, (n) => n.nodeName === 'FORM')).onSubmit({ preventDefault() {} }); });
  await m.settle();
  assert.deepEqual(m.net.sent.filter((s) => s.method === 'POST').map((s) => [s.path, s.body.verdict, s.body.about]), [['/api/feedback', 'bad', { kind: 'last' }]]);
  assert.match(m.view(), /This is not built yet\./);
});

test('narrow width: the tabs move to a bottom bar and Idea is one round 56 px button', async (t) => {
  const m = await app(t, { width: 500 });
  const bottom = find(m.box, (n) => n.attributes['data-nav'] === 'bottom')!;
  assert.deepEqual(bottom.all().filter((n) => n.nodeName === 'A').map((n) => n.textContent), ['Now', 'Plan', 'Insights', 'Loops']);
  assert.ok(!find(header(m), (n) => n.attributes['data-nav'] === 'top'), 'no tabs in the top bar');
  assert.ok(!byText(header(m), 'button', '+ Idea'), 'no "+ Idea" in the top bar');
  const idea = filled(m.box);
  assert.deepEqual(idea.map((n) => n.textContent).sort(), ['Add a project', 'Idea']);
  const fab = idea.find((n) => n.textContent === 'Idea')!;
  assert.match(fab.attributes.class, /size-fab/);
  assert.match(fab.attributes.class, /rounded-round/);
  await resize(1200);
  assert.ok(!find(m.box, (n) => n.attributes['data-nav'] === 'bottom'), 'no bottom bar');
  assert.ok(find(header(m), (n) => n.attributes['data-nav'] === 'top'));
});

test('a 401 from /api/me shows the login screen and opens no stream', async (t) => {
  const { eventSources } = await import('./helpers/web-harness.ts');
  const m = await app(t, { me: null });
  assert.match(m.view(), /Log in to continue/);
  assert.ok(byText(m.box, 'button', 'Log in'));
  assert.ok(!find(m.box, (n) => n.nodeName === 'HEADER'), 'no top bar');
  assert.equal(eventSources.length, 0);
  // Logging in reads /api/me again and shows the app.
  m.net.on('POST /api/auth/login', () => { m.net.me = { user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }; return { ok: true }; });
  const pw = find(m.box, (n) => n.nodeName === 'INPUT')!;
  await act(async () => { props(pw).onChange({ target: { value: 'correct horse' }, currentTarget: pw }); });
  await act(async () => { props(find(m.box, (n) => n.nodeName === 'FORM')).onSubmit({ preventDefault() {} }); });
  await until(() => find(m.box, (n) => n.nodeName === 'HEADER'), 'the app after login', { screen: m.box });
});
