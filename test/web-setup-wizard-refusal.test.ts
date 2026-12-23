// The guided steps say why a save failed, when the reason is known, in place of the line about the connection.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, find, json, mount, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { SettingsChange } from '../shared/setup-schema.ts';

const { Wizard } = await import('../web/src/setup/Wizard.tsx');
const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

type Mode = 'simple' | 'advanced';
const REASON = { plain: 'That folder has no code in it.', tech: 'repo_url: not a git repository' };
const CONNECTION = 'That could not be saved. Check the connection, make the change again and press Next.';

async function draw(t: TestContext, mode: Mode, element: () => ReturnType<typeof createElement>, serve?: (m: Mounted) => void) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? element() : null; }
  await act(async () => setMe(null));
  const m = await mount(t, () => createElement(Later), { me: null });
  serve?.(m);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }); show(true); });
  await m.settle();
  return m;
}

const wizard = (t: TestContext, mode: Mode, answer: (c: SettingsChange) => unknown) =>
  draw(t, mode, () => createElement(Wizard, { kind: 'project', values: {}, onChange: answer, onDone: () => {} }));

function box(m: Mounted): Node_ {
  const l = find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent === 'Where is the code?')!;
  return find(m.box, (n) => n.attributes.id === l.attributes.for)!;
}
const type = async (m: Mounted, value: string) => { const c = box(m); await act(async () => props(c).onChange({ target: { value }, currentTarget: c })); };
const blur = async (m: Mounted) => { const c = box(m); await act(async () => props(c).onBlur({ target: c })); await m.settle(); };
const next = async (m: Mounted) => { const f = find(m.box, (n) => n.nodeName === 'FORM')!; await act(async () => props(f).onSubmit({ preventDefault() {} })); await m.settle(); };
const alerts = (m: Mounted) => (m.box.all() as Node_[]).filter((n) => n.attributes.role === 'alert').map((n) => n.textContent);
const onStep1 = (m: Mounted) => assert.match(m.view(), /Step 1 of 4/);

const SHOWN = [['simple', REASON.plain, REASON.tech], ['advanced', REASON.tech, REASON.plain]] as const;

for (const [mode, says, other] of SHOWN) {
  test(`${mode}: a reason handed over is shown in place of the connection line`, async (t) => {
    for (const answer of [() => REASON, () => Promise.resolve(REASON)]) {
      const m = await wizard(t, mode, answer);
      await type(m, '/srv/thing');
      await next(m);
      onStep1(m);
      assert.equal(alerts(m).length, 1);
      assert.ok(alerts(m)[0]!.startsWith(says), alerts(m)[0]);
      assert.ok(!alerts(m)[0]!.includes(other));
      assert.doesNotMatch(m.view(), /Check the connection/);
    }
  });
}

test('an answer of false still shows the connection line', async (t) => {
  for (const answer of [() => false, () => Promise.resolve(false)]) {
    const m = await wizard(t, 'simple', answer);
    await type(m, '/srv/thing');
    await next(m);
    onStep1(m);
    assert.deepEqual(alerts(m), [CONNECTION]);
  }
});

test('a reason from an earlier save is not told for a later failure without one', async (t) => {
  let answer: unknown = REASON;
  const m = await wizard(t, 'simple', () => answer);
  await type(m, '/srv/thing');
  await blur(m);
  answer = false;
  await type(m, '/srv/other');
  await next(m);
  assert.deepEqual(alerts(m), [CONNECTION]);
});

async function addProject(t: TestContext, mode: Mode, reply: () => Response) {
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  return draw(t, mode, () => createElement(RouterProvider, { router }), (m) => {
    m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [{ value: 'm1', label: 'This laptop' }] } }));
    m.net.on('POST /api/projects', reply);
  });
}
const refuse = () => json(400, { error: REASON.plain, tech: REASON.tech });

for (const [mode, says] of SHOWN) {
  test(`Add a project, ${mode}: what the server refuses is told once, with the server's reason`, async (t) => {
    for (const leaveFirst of [false, true]) {
      const m = await addProject(t, mode, refuse);
      await type(m, '/srv/thing');
      // Before Next is pressed, the page's own line already says it.
      if (leaveFirst) { await blur(m); assert.equal(alerts(m).length, 1); }
      await next(m);
      onStep1(m);
      assert.equal(alerts(m).length, 1);
      assert.ok(alerts(m)[0]!.startsWith(says), alerts(m)[0]);
      assert.doesNotMatch(m.view(), /Check the connection/);
    }
  });
}

test('Add a project: a server that cannot be reached still gets the connection line', async (t) => {
  const m = await addProject(t, 'simple', () => { throw new TypeError('offline'); });
  await type(m, '/srv/thing');
  await next(m);
  onStep1(m);
  assert.ok(alerts(m).includes(CONNECTION), alerts(m).join('|'));
});
