// The Ask box's answer about the one chosen project names it once, under the first sentence: no 'All projects' line and no
// project after a title, and it follows a change of project while it is open. UX: Jakob's Law, Mental Model.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { byText, createElement, find, json, mount, press, text } from './helpers/web-harness.ts';
import type { AskAnswer, AskGroup, AskQuestion } from '../shared/ask.ts';

const { Ask } = await import('../web/src/screens/now/Ask.tsx');
const { SCOPE_KEY, setScope } = await import('../web/src/lib/scope.ts');
const { ASK_BUTTONS } = await import('../shared/ask.ts');

const ID = 'p-garden';
const NAME = 'Garden';
const SINCE = 1000;
const w = (plain: string) => ({ tech: plain, plain });
const task = (id: string, title: string) => ({ id, title, projectName: NAME, at: 1 });
const group = (reason: string, projectName: string | null, ...titles: string[]): AskGroup =>
  ({ text: w(reason), projectName, count: titles.length, taskCount: titles.length, tasks: titles.map((x, i) => task(`T-${reason}-${i}`, x)) });
const answer = (q: AskQuestion, lead: string, ...groups: AskGroup[]): AskAnswer => ({ q, lead: w(lead), groups });

const FAILED = 'Two tries failed today.';
const WAITING = 'Three tasks are waiting.';
const failed = answer('failed', FAILED, group('Tests', null, 'Slow export', 'Login page'));
const waiting = answer('waiting', WAITING, group('Kept by you', null, 'Pick a colour', 'Buy a domain'), group('No engineer', NAME, 'Tidy the list'));

/** Draws the box with the project list served from the first read, and `all` and `one` as the answers without and with the project. */
async function box(t: TestContext, saved: Record<string, string>, all: AskAnswer, one: AskAnswer = all) {
  let wrapped = false;
  const reads: string[] = [];
  const m = await mount(t, () => {
    if (!wrapped) {
      wrapped = true;
      const inner = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (url === '/api/projects') return json(200, { projects: [{ id: ID, values: { name: NAME } }] });
        if (!url.startsWith('/api/ask?')) return inner(url as never, init);
        reads.push(url);
        return json(200, url.endsWith(`&project=${ID}`) ? one : all);
      }) as typeof fetch;
    }
    return createElement(Ask, { since: SINCE });
  }, { saved });
  await press(byText(m.box, 'button', ASK_BUTTONS[all.q]));
  await m.settle();
  /** The text of the answer's own box. */
  const said = () => {
    const found = find(m.box, (n) => n.attributes.role === 'status' && [all, one].some((a) => text(n).includes(a.lead.plain)));
    assert.ok(found, 'the answer is shown');
    return text(found);
  };
  const choose = async (id: string) => { await act(async () => setScope(id)); await m.settle(); };
  return { ...m, reads, said, choose };
}

const times = (where: string, what: string) => where.split(what).length - 1;

function namesOnce(said: string, lead: string, titles: string[]) {
  assert.doesNotMatch(said, /All projects/);
  assert.equal(times(said, NAME), 1, said);
  assert.ok(said.includes(`${lead}${NAME}`), 'the name is right under the first sentence');
  for (const title of titles) assert.ok(said.includes(title), title);
}

function namesEach(said: string, titles: string[]) {
  assert.match(said, /All projects/);
  for (const title of titles) assert.ok(said.includes(`${title} · ${NAME}`), title);
}

test('a chosen project: the failed answer names it once', async (t) => {
  const m = await box(t, { [SCOPE_KEY]: ID }, failed);
  namesOnce(m.said(), FAILED, ['Slow export', 'Login page']);
});

test('a chosen project: the tasks you keep beside a group that names the project', async (t) => {
  const m = await box(t, { [SCOPE_KEY]: ID }, waiting);
  namesOnce(m.said(), WAITING, ['Pick a colour', 'Buy a domain', 'Tidy the list']);
});

test('all projects: the failed answer is as before', async (t) => {
  const m = await box(t, {}, failed);
  namesEach(m.said(), ['Slow export', 'Login page']);
});

test('all projects: the waiting answer is as before', async (t) => {
  const m = await box(t, {}, waiting);
  namesEach(m.said(), ['Pick a colour', 'Buy a domain']);
  assert.ok(!m.said().includes(`Tidy the list · ${NAME}`), 'a group with its own project does not repeat it');
});

test('an open answer follows the choice, both ways', async (t) => {
  const one = answer('failed', 'One try failed today.', group('Tests', null, 'Water the beds'));
  const m = await box(t, {}, failed, one);
  namesEach(m.said(), ['Slow export']);

  await m.choose(ID);
  assert.equal(m.reads.at(-1), `/api/ask?q=failed&since=${SINCE}&project=${ID}`);
  namesOnce(m.said(), one.lead.plain, ['Water the beds']);
  assert.ok(!m.said().includes('Slow export'), 'the earlier answer is gone');

  await m.choose('all');
  namesEach(m.said(), ['Slow export', 'Login page']);
  assert.ok(!m.said().includes('Water the beds'));
});

test('E-ink: both pages of a long group, with a chosen project and with all', async (t) => {
  const titles = Array.from({ length: 7 }, (_, i) => `Seed ${i}`);
  const long = answer('failed', FAILED, group('Tests', null, ...titles));
  for (const chosen of [true, false]) {
    await t.test(chosen ? 'chosen' : 'all', async (t) => {
      const m = await box(t, { 'vibmngr-appearance': 'eink', ...(chosen ? { [SCOPE_KEY]: ID } : {}) }, long);
      const check = (page: string[]) => (chosen ? namesOnce(m.said(), FAILED, page) : namesEach(m.said(), page));
      check(titles.slice(0, 5));
      assert.ok(!m.said().includes('Seed 5'), 'the sixth title is on the next page');
      await press(byText(m.box, 'button', 'Next page'));
      check(titles.slice(5));
    });
  }
});
