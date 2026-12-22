// "Add a project": a failed read and a refused start keep both wordings, Finish says what it is missing, and a refused
// "Take it back" goes away when the reply arrives.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { ApiError, BAD_ANSWER, bothWords } = await import('../web/src/lib/api.ts');
const { markStale, useResource } = await import('../web/src/lib/resource.ts');

const BOTH = { error: 'That cannot be done now.', tech: 'loop state is stopped' };
const NEEDS = 'To finish, first fill in where the code is and a name.';
const IDEA = 'A place for my recipes';
const QUESTIONS = ['Who uses it?'];
const talkOf = (over: Record<string, unknown> = {}) => ({ state: 'none', idea: '', answered: [], questions: [], summary: null, failure: null, cost_usd: 0, ...over });
const DRAFT = { id: 'p2', name: 'Thing', setup_state: 'setting_up', values: { name: 'Thing' } };
const MODES = [
  ['simple', BOTH.error, BOTH.tech, 'Show technical detail'],
  ['advanced', BOTH.tech, BOTH.error, 'Show plain wording'],
] as const;

async function page(t: TestContext, o: { mode?: 'simple' | 'advanced'; view?: 'guided' | 'all'; routes?: (m: Mounted) => void } = {}) {
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: () => void = () => {};
  function Later() { const [on, set] = useState(false); show = () => set(true); return on ? createElement(RouterProvider, { router }) : null; }
  const m = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [{ value: 'm1', label: 'This laptop' }] } }));
  o.routes?.(m);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: o.view ?? 'all' }); show(); });
  await m.settle();
  return m;
}

const alerts = (m: Mounted) => (m.box.all() as Node_[]).filter((n) => n.attributes.role === 'alert');
const alertText = (m: Mounted) => alerts(m).map((n) => n.textContent).join('|');
const click = async (m: Mounted, label: string) => { await act(async () => { await press(byText(m.box, 'button', label)!); }); await m.settle(); };
const focused = (m: Mounted) => (m.box.ownerDocument as any).activeElement as Node_;
const type = async (n: Node_, value: string) => { await act(async () => props(n).onChange({ target: { value }, currentTarget: n })); };
const field = (m: Mounted, label: string) => {
  const l = find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent === label)!;
  return find(m.box, (n) => n.attributes.id === l.attributes.for)!;
};

for (const [mode, first, second, button] of MODES) {
  test(`${mode}: a refused first read shows its own wording, the other on a press, and reads again`, async (t) => {
    let reads = 0;
    const m = await page(t, { mode, routes: (n) => n.net.on('GET /api/projects', () => { reads++; return json(500, BOTH); }) });
    assert.ok(alertText(m).includes(first), alertText(m));
    assert.ok(!alertText(m).includes(second), alertText(m));
    await click(m, button);
    assert.ok(alertText(m).includes(second), alertText(m));
    const before = reads;
    await click(m, 'Try again');
    assert.ok(reads > before);
    assert.ok(alertText(m).includes(second), 'the same failure again leaves the detail open');
  });

  test(`${mode}: a refused start shows both wordings in the line that has the keyboard`, async (t) => {
    const m = await page(t, {
      mode,
      routes: (n) => {
        n.net.on('GET /api/projects', () => ({ projects: [DRAFT], choices: { machines: [] } }));
        n.net.on('GET /api/projects/p2/start-talk', () => talkOf());
        n.net.on('POST /api/projects/p2/finish', () => ({ id: 'p2' }));
        n.net.on('POST /api/loops/p2/start', () => json(409, BOTH));
      },
    });
    await click(m, 'Finish');
    await click(m, 'Start the loop');
    const [alert] = alerts(m);
    assert.ok(alert && focused(m) === alert, 'the alert has the keyboard');
    assert.ok(alert.textContent.includes(first), alert.textContent);
    assert.ok(!alert.textContent.includes(second), alert.textContent);
    await click(m, button);
    assert.ok(alertText(m).includes(second), alertText(m));
  });
}

test('a failed read with one wording has no button for detail', async (t) => {
  const m = await page(t, { mode: 'advanced', routes: (n) => n.net.on('GET /api/projects', () => json(500, { error: 'Something went wrong.' })) });
  assert.match(alertText(m), /Something went wrong\./);
  assert.ok(!byText(m.box, 'button', 'Show plain wording'));
});

test('bothWords: tech when the server sent one, else the plain sentence, and the bad answer for anything else', () => {
  assert.deepEqual(bothWords(new ApiError(400, BOTH)), { plain: BOTH.error, tech: BOTH.tech });
  assert.deepEqual(bothWords(new ApiError(400, { error: 'No.', tech: '' })), { plain: 'No.', tech: 'No.' });
  assert.deepEqual(bothWords(new ApiError(500, undefined)), { plain: BAD_ANSWER, tech: BAD_ANSWER });
  assert.deepEqual(bothWords(new ApiError(500, null)), { plain: BAD_ANSWER, tech: BAD_ANSWER });
  assert.deepEqual(bothWords(new Error('boom')), { plain: BAD_ANSWER, tech: BAD_ANSWER });
});

test('a repeated failure with the same two texts keeps the same problem, and a good read drops it', async (t) => {
  const seen: unknown[] = [];
  let reload: () => void = () => {};
  function Reader() { const r = useResource('/api/repeat'); reload = r.reload; seen.push(r.problem); return null; }
  const m = await mount(t, () => createElement(Reader));
  let reply: () => Response | object = () => json(500, BOTH);
  m.net.on('GET /api/repeat', () => reply());
  const read = async () => { await act(async () => reload()); await m.settle(); return seen.at(-1); };
  const first = await read();
  assert.deepEqual(first, { plain: BOTH.error, tech: BOTH.tech });
  assert.equal(await read(), first);
  reply = () => ({ ok: true });
  assert.equal(await read(), null);
});

const finish = (m: Mounted) => byText(m.box, 'button', 'Finish')!;

test('one-page view: with no draft it says what Finish needs, until the first answer is saved', async (t) => {
  const m = await page(t, {
    routes: (n) => {
      n.net.on('POST /api/projects', () => new Response(JSON.stringify({ id: 'p2', values: { name: 'Thing' } }), { status: 201 }));
      n.net.on('GET /api/projects/p2/start-talk', () => talkOf());
    },
  });
  const line = find(m.box, (n) => n.nodeName === 'SPAN' && n.textContent === NEEDS);
  assert.ok(line, m.view());
  assert.equal(finish(m).attributes['aria-describedby'], line.attributes.id);
  const name = field(m, 'Name');
  await type(name, 'Thing');
  await act(async () => props(name).onBlur({ target: name }));
  await m.settle();
  assert.ok(!m.view().includes(NEEDS), m.view());
  assert.ok(!('aria-describedby' in finish(m).attributes));
});

test('guided view: no line about Finish', async (t) => {
  const m = await page(t, { view: 'guided' });
  assert.ok(!m.view().includes(NEEDS), m.view());
});

const REFUSAL = 'This is no longer waiting, so it cannot be taken back.';
const WAITING = talkOf({ state: 'waiting', idea: IDEA });
const ASKED = talkOf({ state: 'questions', idea: IDEA, questions: QUESTIONS });

async function talkPage(t: TestContext, start: Record<string, unknown>) {
  const server = { talk: start };
  const m = await page(t, {
    routes: (n) => {
      n.net.on('GET /api/projects', () => ({ projects: [DRAFT], choices: { machines: [] } }));
      n.net.on('GET /api/projects/p2/start-talk', () => server.talk);
      n.net.on('POST /api/projects/p2/start-talk', (b) => {
        if (b.stop) server.talk = talkOf({ state: 'thinking', idea: IDEA });
        return json(409, { error: b.stop ? REFUSAL : 'Those answers were not taken.' });
      });
    },
  });
  const arrive = async (talk: Record<string, unknown>) => {
    server.talk = talk;
    await act(async () => markStale('loops'));
    await m.settle();
  };
  return Object.assign(m, { arrive });
}

for (const [name, talk] of [
  ['questions', ASKED],
  ['a summary', talkOf({ state: 'summary', idea: IDEA, summary: { name: 'Recipes', text: 'A recipe list.', first_steps: ['List them'] } })],
  ['a failure', talkOf({ state: 'failed', idea: IDEA, failure: { tech: 'no result', plain: 'No answer came back.' } })],
] as const) {
  test(`a refused 'Take it back' stays while thinking and goes on ${name}`, async (t) => {
    const m = await talkPage(t, WAITING);
    await click(m, 'Take it back');
    assert.equal(alertText(m), REFUSAL);
    await m.arrive(talkOf({ state: 'thinking', idea: IDEA }));
    assert.equal(alertText(m), REFUSAL);
    const line = alerts(m)[0]!;
    assert.ok(focused(m) === line);
    await m.arrive(talk);
    assert.equal(alertText(m), '');
    assert.ok(focused(m) !== line && m.box.all().includes(focused(m)), 'the keyboard stays on the page');
  });
}

test('a refused send of answers keeps its sentence when the talk is read again unchanged', async (t) => {
  const m = await talkPage(t, ASKED);
  await type(field(m, QUESTIONS[0]!), 'Me.');
  await click(m, 'Send answers');
  assert.equal(alertText(m), 'Those answers were not taken.');
  await m.arrive({ ...ASKED });
  assert.equal(alertText(m), 'Those answers were not taken.');
});
