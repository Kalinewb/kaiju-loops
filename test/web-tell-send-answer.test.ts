// A send from Idea or Feedback that gets no answer ends with a plain reason, and a reopened panel says when one was taken.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { screenSettler } from './helpers/settle.ts';
import { choose, createElement, find, fireWindow, json, mount, press, props, byText } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { IdeaPanel } = await import('../web/src/app/IdeaPanel.tsx');
const { FeedbackPanel } = await import('../web/src/app/FeedbackPanel.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { forgetSends } = await import('../web/src/lib/drafts.ts');
const { READ_LIMIT_MS, SEND_LIMIT_MS, api } = await import('../web/src/lib/api.ts');
const { connection } = await import('../web/src/lib/connection.ts');
const { setMe } = await import('../web/src/lib/me.ts');

type Which = 'idea' | 'feedback';
const PATH = { idea: '/api/ideas', feedback: '/api/feedback' };
const BUSY = { idea: 'Adding…', feedback: 'Sending…' };
const IDLE = { idea: 'Add', feedback: 'Send' };
const SENTENCE = 'Saved, and the team has it.';
const REPLY = { idea: { id: 'x', note: { plain: SENTENCE, tech: 'saved' } }, feedback: { text: SENTENCE } };
const PLAIN = 'VibMngr did not answer in time. It may still have arrived, so look before you send it again. Your words are kept.';
const TECH = 'no answer to the send within the time limit of 30 seconds; the server may have processed the request';

const node = (m: Mounted, name: string) => find(m.box, (n) => n.nodeName === name)!;
const field = (m: Mounted, which: Which) => (which === 'idea' ? node(m, 'TEXTAREA') : find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.type === 'text')!);
const words = (m: Mounted, which: Which) => props(field(m, which)).value as string;
const button = (m: Mounted) => find(m.box, (n) => n.nodeName === 'BUTTON' && props(n)?.type === 'submit')!;
const said = (m: Mounted) => find(m.box, (n) => n.nodeName === 'P' && n.attributes.role === 'status' && n.textContent === SENTENCE);
/** Lets promises and drawing run without moving the clock, which the tests move by hand. */
const flush = async () => { for (let i = 0; i < 20; i++) await act(async () => { await new Promise<void>((r) => setImmediate(r)); }); };

/** The panels as the app holds them, one at a time. Each answer is held back until the test gives it; the abort is ignored. */
async function app(t: TestContext) {
  forgetSends();
  connection.report(true);
  let show: (v: Which | null) => void = () => {};
  const Host = () => {
    const [shown, setShown] = useState<Which | null>(null);
    show = setShown;
    const Panel = shown === 'idea' ? IdeaPanel : FeedbackPanel;
    return createElement(Fragment, null, shown ? createElement(Panel, { key: shown, onClose: () => setShown(null) }) : null, createElement(ToastHost));
  };
  const m = await mount(t, () => createElement(Host));
  m.net.on('GET /api/feedback/choices', () => ({ projects: [], tasks: [], last: null }));
  const answers: ((r: Response) => void)[] = [];
  for (const path of Object.values(PATH)) m.net.on(`POST ${path}`, () => new Promise<Response>((r) => { answers.push(r); }));
  const settle = screenSettler(m.box, { quietMs: 40, held: () => answers.length });
  let frozen = false; // the settler waits on the clock, so it cannot be used while that stands still
  const open = async (which: Which) => { await act(async () => show(which)); await (frozen ? flush() : settle()); };
  const close = async () => { await act(async () => { fireWindow('keydown', { key: 'Escape' }); }); assert.ok(!node(m, 'FORM')); };
  const type = async (which: Which, v: string) => {
    if (which === 'feedback') await choose(find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.value === 'good')!);
    await act(async () => { props(field(m, which)).onChange({ target: { value: v }, currentTarget: field(m, which) }); });
  };
  /** From here on the clock stands still until the test ticks it. */
  const freeze = () => { frozen = true; t.mock.timers.enable({ apis: ['setTimeout'] }); };
  const submit = async () => { await act(async () => { props(node(m, 'FORM')).onSubmit({ preventDefault() {} }); }); await flush(); };
  const tick = async (ms: number) => { await act(async () => { t.mock.timers.tick(ms); }); await flush(); };
  const respond = async (which: Which, headers: Record<string, string> = {}) => {
    await act(async () => { answers.at(-1)!(new Response(JSON.stringify(REPLY[which]), { status: 201, headers })); });
    await flush();
    await tick(100); // the lists are told to read again
  };
  const advanced = async () => { await act(async () => setMe({ ...m.net.me, mode: 'advanced' })); };
  return { m, open, close, type, freeze, submit, tick, respond, advanced, answers };
}

const assertBusy = (m: Mounted, which: Which) => {
  assert.equal(button(m).textContent, BUSY[which]);
  assert.ok(props(button(m)).disabled);
};
const assertGaveUp = (m: Mounted, which: Which) => {
  assert.equal(button(m).textContent, IDLE[which]);
  assert.ok(!props(button(m)).disabled);
  assert.equal(words(m, which), 'Kept words');
  assert.ok(m.view().includes(PLAIN));
  assert.equal(said(m), undefined);
  assert.ok(connection.lost(), 'the server counts as not reached');
};

for (const which of ['idea', 'feedback'] as const) {
  for (const reopened of [false, true]) {
    const where = reopened ? 'a reopened panel' : 'the panel';

    test(`${which}: a send without an answer ends after the limit in ${where}, with both wordings`, async (t) => {
      const a = await app(t);
      await a.open(which);
      await a.type(which, 'Kept words');
      a.freeze();
      await a.submit();
      if (reopened) { await a.close(); await a.open(which); }
      await a.tick(SEND_LIMIT_MS - 1);
      assertBusy(a.m, which);
      assert.ok(!a.m.view().includes(PLAIN));
      await a.tick(1);
      assertGaveUp(a.m, which);
      assert.ok(!a.m.view().includes(TECH));
      await a.advanced();
      assert.ok(a.m.view().includes(TECH));
    });
  }

  test(`${which}: an answer that comes after the limit changes nothing`, async (t) => {
    const a = await app(t);
    await a.open(which);
    await a.type(which, 'Kept words');
    a.freeze();
    await a.submit();
    await a.tick(SEND_LIMIT_MS);
    const before = a.m.view();
    await a.respond(which, { 'x-change-id': 'c1' });
    assert.equal(a.m.view(), before);
    assertGaveUp(a.m, which);
  });

  test(`${which}: an answer just before the limit counts`, async (t) => {
    const a = await app(t);
    await a.open(which);
    await a.type(which, 'Kept words');
    a.freeze();
    await a.submit();
    await a.tick(SEND_LIMIT_MS - 1);
    await a.respond(which);
    await a.tick(SEND_LIMIT_MS);
    assert.ok(said(a.m));
    assert.ok(!a.m.view().includes(PLAIN));
    assert.ok(!node(a.m, 'FORM'), 'the panel that sent it shows the sentence in the place of the form');
    assert.ok(!connection.lost());
  });

  test(`${which}: an answer whose text never ends is cut off too`, async (t) => {
    const a = await app(t);
    await a.open(which);
    await a.type(which, 'Kept words');
    a.freeze();
    await a.submit();
    await act(async () => { a.answers[0](new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"id":')); } }), { status: 201 })); });
    await flush();
    assertBusy(a.m, which);
    await a.tick(SEND_LIMIT_MS);
    assertGaveUp(a.m, which);
  });

  /** Sends, closes, opens again, then the send is accepted. */
  const reopenedAndAccepted = async (t: TestContext, newer = '') => {
    const a = await app(t);
    await a.open(which);
    await a.type(which, 'Sent words');
    a.freeze();
    await a.submit();
    await a.close();
    await a.open(which);
    if (newer) await a.type(which, newer);
    await a.respond(which, { 'x-change-id': 'c1' });
    return a;
  };

  test(`${which}: a reopened panel shows the sentence above an empty form, and typing takes it away`, async (t) => {
    const a = await reopenedAndAccepted(t);
    assert.ok(said(a.m));
    assert.equal(words(a.m, which), '');
    const all = a.m.box.all() as Node_[];
    assert.ok(all.indexOf(said(a.m)!) < all.indexOf(node(a.m, 'FORM')));
    await a.type(which, 'Next');
    assert.equal(said(a.m), undefined);
  });

  test(`${which}: sending again takes the sentence away`, async (t) => {
    const a = await reopenedAndAccepted(t, 'Newer words');
    assert.ok(said(a.m));
    await a.submit();
    assertBusy(a.m, which);
    assert.equal(said(a.m), undefined);
  });

  test(`${which}: Undo takes the sentence away`, async (t) => {
    const a = await reopenedAndAccepted(t);
    a.m.net.on('POST /api/undo/c1', () => json(200, {}));
    assert.ok(said(a.m));
    await press(byText(a.m.box, 'button', 'Undo'));
    await flush();
    await a.tick(100); // the lists are told to read again; a clock left standing would hold up the next test
    assert.equal(words(a.m, which), 'Sent words');
    assert.equal(said(a.m), undefined);
  });

  test(`${which}: closing the panel takes the sentence away`, async (t) => {
    const a = await reopenedAndAccepted(t);
    assert.ok(said(a.m));
    await a.close();
    await a.open(which);
    assert.equal(said(a.m), undefined);
  });

  test(`${which}: newer words stay under the sentence`, async (t) => {
    const a = await reopenedAndAccepted(t, 'Newer words');
    assert.ok(said(a.m));
    assert.equal(words(a.m, which), 'Newer words');
  });

  test(`${which}: with no panel open at the answer, the next one shows no sentence`, async (t) => {
    const a = await app(t);
    await a.open(which);
    await a.type(which, 'Sent words');
    a.freeze();
    await a.submit();
    await a.close();
    await a.respond(which);
    await a.open(which);
    assert.ok(node(a.m, 'FORM'));
    assert.equal(said(a.m), undefined);
    assert.equal(words(a.m, which), '');
  });
}

test('A read ends after its own limit and is aborted', async (t) => {
  const a = await app(t);
  let signal: AbortSignal | null | undefined = null;
  const inner = globalThis.fetch;
  globalThis.fetch = ((_: unknown, init?: RequestInit) => { signal = init?.signal; return new Promise<Response>(() => {}); }) as typeof fetch;
  t.after(() => { globalThis.fetch = inner; });
  a.freeze();
  let done = false;
  const read = api.me().finally(() => { done = true; });
  const failed = assert.rejects(read, (x: any) => x.status === 0 && x.body.code === 'read_no_answer'
    && x.message === 'VibMngr did not answer in time. Check your connection, then try again.');
  assert.ok(signal);
  await a.tick(READ_LIMIT_MS - 1);
  assert.ok(!done);
  await a.tick(1);
  await failed;
  assert.ok((signal as AbortSignal).aborted);
});

test('The limit aborts the request', async (t) => {
  const a = await app(t);
  let signal: AbortSignal | undefined;
  const inner = globalThis.fetch;
  globalThis.fetch = ((_: unknown, init?: RequestInit) => { signal = init!.signal!; return new Promise<Response>(() => {}); }) as typeof fetch;
  t.after(() => { globalThis.fetch = inner; });
  a.freeze();
  const failed = assert.rejects(api.sendIdea({ text: 'An idea' }), { status: 0, message: PLAIN });
  await a.tick(SEND_LIMIT_MS);
  await failed;
  assert.ok(signal!.aborted);
});
