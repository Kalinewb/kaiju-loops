// "Needs you": a question and a finished change sent back need words, so an empty field sends nothing and says so.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, dialogs, eventSources, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { Mode } from '../shared/api.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { OpenQuestion } from '../shared/questions.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');
const { refreshAll } = await import('../web/src/lib/resource.ts');

const midnight = () => new Date().setHours(0, 0, 0, 0);
const none = { tech: 'none', plain: 'None.' };
const board: NowAnswer = {
  projects: 1, since: midnight(), cards: [], red: [], moves: [],
  figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 },
};
const asked = (id: string, more: Partial<OpenQuestion> = {}): OpenQuestion => ({
  id, kind: 'decision', project: 'Notch', taskId: `N-${id}`, taskTitle: `Title of ${id}`, blocks: 'This task waits for your OK.',
  body: { tech: 'approval required', plain: 'The change is ready. Merge it, send it back to be done again, or drop it.' },
  choices: [{ label: 'Merge it', action: 'approve', primary: true }, { label: 'Send it back', action: 'retry' }, { label: 'Drop it', action: 'drop' }],
  canDismiss: false, takesAnswer: true, ...more,
});
const own = (id: string, first = 'I answered it') => asked(id, { kind: 'question', choices: [{ label: first, action: 'retry', primary: true }, { label: 'Drop this task', action: 'drop' }] });

async function now(t: TestContext, questions: () => OpenQuestion[], opts: { mode?: Mode; saved?: Record<string, string> } = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)),
    { me: { user: { id: 'u', name: 'O' }, mode: opts.mode ?? 'simple', setup: 'guided' }, saved: opts.saved });
  const { setMe } = await import('../web/src/lib/me.ts');
  await act(async () => setMe(m.net.me));
  m.net.on(`GET /api/now?since=${midnight()}`, () => board);
  m.net.on('GET /api/questions', () => ({ questions: questions() }));
  openStream();
  // E-ink opens no live connection, so it is told to read everything again.
  await act(async () => { if (eventSources[0]) eventSources[0].onmessage!({ data: JSON.stringify({ topic: 'questions' }) }); else refreshAll(); });
  await m.settle();
  const posts = () => m.net.sent.filter((s) => s.method === 'POST').map((s) => [s.path, s.body]);
  return { ...m, posts };
}

type Box = { box: Node_ };
const nodes = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
const card = (m: Box, id: string) => nodes(m.box, 'ARTICLE').find((n) => n.textContent.includes(`Title of ${id}`))!;
const field = (m: Box, id: string) => nodes(card(m, id), 'INPUT')[0];
const line = (m: Box, id: string) => (card(m, id).all() as Node_[]).find((n) => n.attributes.id === field(m, id).attributes['aria-describedby'])?.textContent;
const type = (m: Box, id: string, text: string) => act(async () => { props(field(m, id)).onChange({ target: { value: text } }); });
const enter = (m: Box, id: string) => act(async () => { props(nodes(card(m, id), 'FORM')[0]).onSubmit({ preventDefault() {} }); });
const button = (m: Box, id: string, name: string) => byText(card(m, id), 'button', name)!;
async function changed(m: { settle: () => Promise<void> }) {
  await act(() => new Promise<void>((done) => setTimeout(done, 100)));
  await m.settle();
}
const KINDS = [
  { what: 'an engineer\'s question', question: () => own('a'), choice: 'I answered it', plain: 'Write your answer first.', tech: 'answer not sent: the text is empty after trimming' },
  { what: 'a finished change', question: () => asked('a'), choice: 'Send it back', plain: 'Write what should be different first.', tech: 'send back not sent: the text is empty after trimming' },
];
const WAYS = [
  ['Simple', {}, 'plain'], ['Advanced', { mode: 'advanced' }, 'tech'], ['E-ink', { saved: { 'vibmngr-appearance': 'eink' } }, 'plain'],
] as const;
const focused = () => (document as unknown as { activeElement: unknown }).activeElement;
const alerts = (m: Box, id: string) => (card(m, id).all() as Node_[]).filter((n) => n.attributes.role === 'alert').map((n) => n.textContent);

for (const k of KINDS) {
  for (const [mode, opts, wording] of WAYS) {
    for (const [how, send] of [
      ['a press', (m: Box) => press(button(m, 'a', k.choice))],
      ['Enter', (m: Box) => enter(m, 'a')],
    ] as const) {
      test(`${k.what}, ${mode}: ${how} with an empty field or only spaces sends nothing and says what to write`, async (t) => {
        const m = await now(t, () => [k.question()], opts);
        m.net.on('POST /api/questions/a/answer', () => ({ ok: true, changeId: null }));
        for (const blank of ['', '   ']) {
          // Something typed first, so each blank text starts without the line.
          await type(m, 'a', 'x');
          await type(m, 'a', blank);
          assert.deepEqual(alerts(m, 'a'), []);
          const other = button(m, 'a', 'Drop this task') ?? button(m, 'a', 'Merge it');
          other.focus();
          assert.equal(!!props(button(m, 'a', k.choice)).disabled, false);
          await send(m); await changed(m);
          assert.deepEqual(m.posts(), []);
          assert.ok(card(m, 'a'), 'the card stays');
          assert.equal(focused(), field(m, 'a'));
          assert.deepEqual(alerts(m, 'a'), [k[wording]]);
          assert.equal(line(m, 'a'), k[wording], 'tied to the field');
          assert.equal(field(m, 'a').attributes['aria-invalid'], 'true');
          await type(m, 'a', '  ');
          assert.deepEqual(alerts(m, 'a'), [k[wording]], 'spaces are nothing typed');
        }
        await type(m, 'a', ' Blue ');
        assert.deepEqual(alerts(m, 'a'), []);
        assert.ok(!field(m, 'a').attributes['aria-invalid']);
        await send(m); await changed(m);
        assert.deepEqual(m.posts(), [['/api/questions/a/answer', { choice: k.choice, text: 'Blue' }]]);
        assert.equal(dialogs(m.box).length, 0);
      });
    }
  }
}

test('"Try again" with an empty field still sends', async (t) => {
  const m = await now(t, () => [own('a', 'Try again')]);
  m.net.on('POST /api/questions/a/answer', () => ({ ok: true, changeId: null }));
  await press(button(m, 'a', 'Try again')); await changed(m);
  assert.deepEqual(m.posts(), [['/api/questions/a/answer', { choice: 'Try again' }]]);
});

for (const choice of ['Merge it', 'Drop it']) {
  test(`"${choice}" sends with an empty field`, async (t) => {
    const m = await now(t, () => [asked('a')]);
    m.net.on('POST /api/questions/a/answer', () => ({ ok: true, changeId: null }));
    await press(button(m, 'a', choice)); await changed(m);
    assert.deepEqual(m.posts(), [['/api/questions/a/answer', { choice }]]);
  });
}
