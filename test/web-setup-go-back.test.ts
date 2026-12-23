// "Go back" on Add a project: when drawing the examples, making the mock or writing the promises again waits or has failed,
// one press brings the finished one from before back. Stubbed answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { lockedMock } from '../shared/locked-mock.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype' };
const TALK = { state: 'summary', idea: 'Recipes', answered: [], questions: [], summary: SUMMARY, failure: null, cost_usd: 0 };
const LOOK = { name: 'Paper', line: 'Calm, like a cookbook.', css: 'h1 { margin: 0 }', html: '<main><h1>Paper recipes</h1></main>' };
const PAGE = lockedMock({ title: 'Recipe box', mock: { css: 'h1 { margin: 0 }', screens: [{ id: 'list', title: 'All recipes', html: '<main><h1>Soup</h1></main>' }, { id: 'add', title: 'Add one', html: '<main><h1>New</h1></main>' }], added: [] }, removed: [] });
const WAIT = { code: 'mock_wait_pickup', tech: 'queued: the machine has not claimed the job yet', plain: 'The computer picks this up within a few seconds.' };
const FAILURE = { code: 'mock_lost', tech: 'lost: the lease ran out before the machine answered', plain: 'The computer stopped answering. Try again.' };
const REFUSAL = { error: 'There is nothing from before to go back to.', tech: 'go back refused: no finished job from before' };

const BASE = { failure: null, cost_usd: 0 };
const EMPTY = {
  looks: { ...BASE, can_draw: true, state: 'none', looks: [] as unknown[], chosen: null as number | null },
  mock: { ...BASE, can_make: true, state: 'none', page: null as string | null, screens: [] as unknown[], added: [] as unknown[] },
  promises: { ...BASE, can_make: true, undecided: 0, state: 'none', lines: [] as unknown[], outdated: false },
};
const DONE = {
  looks: { ...EMPTY.looks, state: 'done', looks: [LOOK], chosen: 0 },
  mock: { ...EMPTY.mock, state: 'done', page: PAGE, screens: [{ id: 'list', title: 'All recipes' }] },
  promises: { ...EMPTY.promises, state: 'done', lines: [{ id: 'a', kind: 'promise', text: 'You can add a recipe.', by: 'ai' }] },
};
const EMPTY_NO_LOOK = { ...EMPTY.mock, can_make: false };
type Part = keyof typeof EMPTY;

const PARTS = [
  { part: 'looks', id: 'choose-look', label: 'Go back to the last examples', busy: 'drawing', found: 'Choose a look' },
  { part: 'mock', id: 'try-mock', label: 'Go back to the last mock', busy: 'making', found: 'Try the mock' },
  { part: 'promises', id: 'check-promises', label: 'Go back to the last list', busy: 'writing', found: 'Check the promises' },
] as const;

const stateOf = (part: Part, state: string, over: Record<string, unknown> = {}) => ({
  ...(state === 'done' ? DONE[part] : EMPTY[part]), state,
  ...(state === 'waiting' ? { wait: WAIT } : {}), ...(state === 'failed' ? { failure: FAILURE } : {}), ...over,
});

/** The page against a stub in which the parts before `part` are done and `part` stands as `answer` says. */
async function page(t: TestContext, part: Part, answer: object, mode: 'simple' | 'advanced') {
  const server = {
    looks: (part === 'looks' ? answer : DONE.looks) as object,
    mock: (part === 'mock' ? answer : part === 'looks' ? DONE.mock : { ...EMPTY.mock }) as object,
    promises: (part === 'promises' ? answer : EMPTY.promises) as object,
    refuse: false,
    /** While set, the answer to going back is held until it resolves. */
    hold: null as null | Promise<void>,
  };
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p2', name: 'Recipes', setup_state: 'setting_up', values: { name: 'Recipes' } }], choices: { machines: [] } }));
  m.net.on('GET /api/projects/p2/start-talk', () => TALK);
  for (const p of ['looks', 'mock', 'promises'] as const) m.net.on(`GET /api/projects/p2/${p}`, () => server[p]);
  // As the server does it: no mock is offered while no look is chosen.
  m.net.on('GET /api/projects/p2/mock', () => ((server.looks as { chosen: number | null }).chosen === null ? EMPTY_NO_LOOK : server.mock));
  m.net.on(`POST /api/projects/p2/${part}/back`, () => {
    const reply = () => {
      if (server.refuse) return json(409, REFUSAL);
      server[part] = DONE[part];
      return json(200, DONE[part]);
    };
    return server.hold ? server.hold.then(reply) : reply();
  });
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'all' }); show(true); });
  /** The app reads everything again a moment after a send. */
  const settled = async () => {
    await act(async () => { await new Promise((end) => setTimeout(end, 100)); });
    await m.settle();
  };
  await settled();
  return Object.assign(m, { server, settled });
}
type Page = Awaited<ReturnType<typeof page>>;

const all = (n: Node_) => n.all() as Node_[];
const sectionOf = (m: Mounted, id: string) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === id)!;
const buttonIn = (m: Mounted, id: string, label: string) => byText(sectionOf(m, id), 'button', label);
const roles = (m: Mounted, id: string, role: string) => all(sectionOf(m, id)).filter((n) => n.attributes.role === role);
const focused = (m: Mounted) => (m.box.ownerDocument as any).activeElement as Node_;
const posts = (m: Mounted) => m.net.sent.filter((s) => s.method === 'POST').map((s) => [s.path, s.body]);
const click = async (p: Page, n: Node_ | undefined) => {
  await act(async () => { (n as any).focus(); });
  await press(n);
  await p.settled();
};

for (const mode of ['simple', 'advanced'] as const) {
  for (const { part, id, label, busy, found } of PARTS) {
    for (const state of ['none', 'waiting', busy, 'failed', 'done']) {
      const offered = state === 'waiting' || state === 'failed';
      test(`${mode} ${part}: ${state} ${offered ? 'has the button only with something to go back to' : 'has no button'}`, async (t) => {
        await t.test('with back', async (s) => {
          const m = await page(s, part, stateOf(part, state, { back: true }), mode);
          assert.equal(!!buttonIn(m, id, label), offered);
          assert.deepEqual(dialogs(m.box), []);
        });
        if (offered) await t.test('without back', async (s) => {
          const m = await page(s, part, stateOf(part, state), mode);
          assert.ok(buttonIn(m, id, state === 'waiting' ? 'Ask again' : 'Try again'));
          assert.ok(!buttonIn(m, id, label));
        });
      });
    }

    for (const state of ['waiting', 'failed']) {
      test(`${mode} ${part}: two quick presses after ${state} send one request, and what was finished is back`, async (t) => {
        const m = await page(t, part, stateOf(part, state, { back: true }), mode);
        const back = buttonIn(m, id, label)!;
        await act(async () => { (back as any).focus(); props(back).onClick(); props(back).onClick(); });
        await m.settled();
        assert.deepEqual(posts(m), [[`/api/projects/p2/${part}/back`, undefined]]);
        assert.ok(!buttonIn(m, id, label));
        assert.ok(!buttonIn(m, id, 'Try again'));
        assert.ok(!buttonIn(m, id, 'Ask again'));
        const text = sectionOf(m, id).textContent;
        assert.ok(!text.includes(FAILURE.plain) && !text.includes(FAILURE.tech) && !text.includes(WAIT.plain) && !text.includes(WAIT.tech));
        if (part === 'looks') assert.ok(text.includes('Paper'));
        if (part === 'mock') assert.ok(find(sectionOf(m, id), (n) => n.nodeName === 'IFRAME'));
        if (part === 'promises') assert.ok(text.includes('You can add a recipe.'));
        assert.ok(focused(m) === byText(sectionOf(m, id), 'h2', found), 'the heading has the keyboard');
        assert.deepEqual(dialogs(m.box), []);
      });

      test(`${mode} ${part}: after ${state}, the keyboard stays where the person moved it meanwhile`, async (t) => {
        const m = await page(t, part, stateOf(part, state, { back: true }), mode);
        let answer = () => {};
        m.server.hold = new Promise<void>((end) => { answer = end; });
        await press(buttonIn(m, id, label)); // the answer is held, so the page is not waited for yet
        // A control outside this part, which the answer leaves on the page.
        const own = all(sectionOf(m, id));
        const other = all(m.box).find((n) => ['INPUT', 'TEXTAREA', 'BUTTON'].includes(n.nodeName) && !own.includes(n))!;
        await act(async () => { (other as any).focus(); });
        await act(async () => answer());
        await m.settled();
        assert.ok(!buttonIn(m, id, label), 'the answer is shown');
        assert.ok(focused(m) === other);
      });
    }

    test(`${mode} ${part}: a refusal shows both wordings, takes the keyboard and leaves Try again`, async (t) => {
      const m = await page(t, part, stateOf(part, 'failed', { back: true }), mode);
      m.server.refuse = true;
      await click(m, buttonIn(m, id, label));
      const alerts = roles(m, id, 'alert');
      assert.equal(alerts.length, 1);
      assert.ok(focused(m) === alerts[0], 'the refusal has the keyboard');
      const [shown, hidden, open] = mode === 'simple' ? [REFUSAL.error, REFUSAL.tech, 'Show technical detail'] : [REFUSAL.tech, REFUSAL.error, 'Show plain wording'];
      assert.ok(alerts[0]!.textContent.includes(shown!));
      assert.ok(!alerts[0]!.textContent.includes(hidden!));
      await click(m, byText(alerts[0]!, 'button', open!));
      assert.ok(alerts[0]!.textContent.includes(hidden!));
      assert.ok(buttonIn(m, id, 'Try again'));
      assert.ok(buttonIn(m, id, label));
      assert.deepEqual(dialogs(m.box), []);
    });
  }

  test(`${mode}: after going back on the examples, the chosen card says Chosen and the mock is read again`, async (t) => {
    const m = await page(t, 'looks', stateOf('looks', 'failed', { back: true }), mode);
    assert.ok(!sectionOf(m, 'try-mock'));
    const reads = () => m.net.sent.filter((s) => s.path === '/api/projects/p2/mock').length;
    const before = reads();
    await click(m, buttonIn(m, 'choose-look', 'Go back to the last examples'));
    assert.ok(byText(sectionOf(m, 'choose-look'), 'p', 'Chosen'));
    assert.ok(reads() > before);
    assert.ok(find(sectionOf(m, 'try-mock'), (n) => n.nodeName === 'IFRAME'));
  });

  test(`${mode}: the list can be gone back to while a part is undecided, and Try again stays off with its reason`, async (t) => {
    const m = await page(t, 'promises', stateOf('promises', 'failed', { back: true, can_make: false, undecided: 2 }), mode);
    const again = buttonIn(m, 'check-promises', 'Try again')!;
    assert.equal(props(again).disabled, true);
    const reason = find(sectionOf(m, 'check-promises'), (n) => n.attributes.id === again.attributes['aria-describedby']);
    assert.equal(reason?.textContent, 'First choose Keep or Remove for every part above.');
    const back = buttonIn(m, 'check-promises', 'Go back to the last list')!;
    assert.ok(!props(back).disabled && !props(back)['aria-disabled']);
    await click(m, back);
    assert.deepEqual(posts(m), [['/api/projects/p2/promises/back', undefined]]);
    assert.ok(sectionOf(m, 'check-promises').textContent.includes('You can add a recipe.'));
    assert.deepEqual(dialogs(m.box), []);
  });
}
