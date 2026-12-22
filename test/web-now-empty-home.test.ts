// The home screen before there is a project: what it says, the two buttons, and filling it with sample data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, filled, find, json, mount, press, props } from './helpers/web-harness.ts';
import { page } from './helpers/web-page.ts';
import { until } from './helpers/settle.ts';
import { assertBefore } from './helpers/text-order.ts';
import type { Mode } from '../shared/api.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const COMMAND = 'node server/cli.ts sample';

/** Draws the Now screen with no project; the fake server answers /api/sample with `sample`. */
async function home(t: TestContext, o: { mode?: Mode; sample?: () => Response | object | Promise<Response | object> } = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const mode = o.mode ?? 'simple';
  const m = await mount(t, () => createElement(RouterProvider, { router }), { me: { user: { id: 'u', name: 'O' }, mode, setup: 'guided' } });
  if (o.sample) m.net.routes.set('POST /api/sample', o.sample);
  await act(async () => { setMe(m.net.me); });
  await m.settle();
  return m;
}
type Home = Awaited<ReturnType<typeof home>>;
const posts = (m: Home) => m.net.sent.filter((s) => s.method === 'POST' && s.path === '/api/sample');
const nowReads = (m: Home) => m.net.sent.filter((s) => s.method === 'GET' && s.path.startsWith('/api/now?')).length;
const fillButton = (m: Home) => find(m.box, (n) => n.nodeName === 'BUTTON' && /sample data/.test(n.textContent))!;

test('it says what happens next and offers two buttons, one filled, with a calm line under them', async (t) => {
  const m = await home(t);
  const v = m.view();
  assertBefore(v, 'No project yet.', 'Add a project.');
  assertBefore(v, 'Add a project.', 'A team starts on it.');
  assertBefore(v, 'A team starts on it.', 'What is stuck and what needs you shows here.');
  assertBefore(v, 'Fill with sample data', 'Sample data is made up, marked as sample, and removed in one step.');
  assert.equal(find(m.box, (n) => n.nodeName === 'OL')!.querySelectorAll('li').length, 3);
  assert.equal(filled(m.box).length, 1);
  assert.ok(filled(m.box)[0] === byText(m.box, 'a', 'Add a project'), 'the link is the filled one');
  assert.equal(fillButton(m).attributes['data-variant'], 'plain');
});

test('Add a project links to the setup page', async (t) => {
  const m = await home(t);
  assert.equal(byText(m.box, 'a', 'Add a project')!.attributes.href, '/setup');
});

test('Fill sends one POST, keeps both buttons off while it works, then asks for Now again', async (t) => {
  let answer: (r: object) => void = () => {};
  const m = await home(t, { sample: () => new Promise<object>((done) => { answer = done; }) });
  const before = nowReads(m);
  const button = fillButton(m);
  await press(button);
  await press(button);
  assert.equal(posts(m).length, 1);
  assert.equal(props(button).disabled, true);
  assert.equal(byText(m.box, 'a', 'Add a project')!.attributes['aria-disabled'], 'true');
  assert.equal(nowReads(m), before);
  await act(async () => answer({ projects: 2, tasks: 9 }));
  // The lists are read again a moment after the change (lib/api.ts), so wait for it.
  await until(() => nowReads(m) > before, 'Now read again');
  await m.settle();
  assert.equal(posts(m).length, 1);
  assert.equal(nowReads(m), before + 1);
  assert.equal(props(fillButton(m)).disabled, true);
});

test('a refusal shows the server\'s words in an alert that takes focus, and the buttons work again', async (t) => {
  const words = 'Sample data is already there, so nothing was added.';
  const m = await home(t, { sample: () => json(409, { error: words }) });
  await press(fillButton(m));
  await m.settle();
  const alert = find(m.box, (n) => n.attributes.role === 'alert')!;
  assert.equal(alert.textContent, words);
  assert.ok(page.activeElement === alert, 'the alert takes focus');
  assert.equal(props(fillButton(m)).disabled, false);
  assert.equal(byText(m.box, 'a', 'Add a project')!.attributes['aria-disabled'], undefined);
});

test('Simple hides the command and Advanced shows it', async (t) => {
  await t.test('Simple', async (s) => { assert.equal((await home(s)).view().includes(COMMAND), false); });
  await t.test('Advanced', async (s) => { assert.ok((await home(s, { mode: 'advanced' })).view().includes(COMMAND)); });
});
