// A helper for the walks over the sample screens (wide and phone), not a test: the small finders, what counts as
// technical text, and `open`, which draws an address against a real server and gives back `check` to judge what is shown.
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, find, mount, press } from './web-harness.ts';
import { screenSettler } from './settle.ts';
import type { Node_ } from './web-harness.ts';
import type { setup } from './server.ts';
import { words } from '../../shared/words.ts';
import type { Appearance } from '../../shared/api.ts';

const { App } = await import('../../web/src/app/App.tsx');
const { AppRoutes } = await import('../../web/src/app/router.tsx');
const { ToastHost } = await import('../../web/src/components/Toast.tsx');
const { setMe } = await import('../../web/src/lib/me.ts');

export const NAMES = ['Northwind Shop', 'Ledger API', 'Pocket Notes'];
export const MODES = ['simple', 'advanced'] as const;
export type Mode = (typeof MODES)[number];

/** A task id, a uuid, a web address, a command, a file path or pattern, or a model name (from engine-sample-talk.test.ts). */
const BAD = /\b[A-Z]{2}\d?-\d+\b|[0-9a-f]{8}-[0-9a-f]{4}|sample[-_]|https?:|\b\w+\/[\w./-]+|\*\*|\*\.\w|\w\.(ts|md|json)\b|\b(npm|npx|node|git) [a-z]|claude|opus|sonnet|haiku|fable|gpt|gemini/i;

const els = (box: Node_) => box.all().filter((n) => n.nodeType === 1) as Node_[];
export const tag = (box: Node_, name: string) => els(box).filter((n) => n.nodeName === name);
export const button = (box: Node_, label: string) => find(box, (n) => n.nodeName === 'BUTTON' && n.textContent.trim() === label);
export const buttons = (box: Node_, label: string) => tag(box, 'BUTTON').filter((n) => n.textContent.trim() === label);
export const labelled = (box: Node_, label: string) => els(box).find((n) => n.attributes['aria-label'] === label);
/** The section under a heading with these words. */
export const section = (box: Node_, title: string) => {
  const found = tag(box, 'SECTION').find((s) => tag(s, 'H2').some((h) => h.textContent.startsWith(title)));
  assert.ok(found, `no section "${title}"`);
  return found;
};
/** What a person reads: the text, each element apart from the next, and the names read out or shown on hover. */
const read = (n: Node_): string => {
  const own = ['aria-label', 'title', 'placeholder'].map((k) => n.attributes?.[k]).filter(Boolean).join('\n');
  const inside = n.childNodes.length ? (n.childNodes as Node_[]).map((c) => (c.nodeType === 3 ? c.nodeValue : `\n${read(c)}\n`)).join('') : n.nodeValue;
  return own ? `${own}\n${inside}` : inside;
};

/** Follows a project page's link to one of the three pages behind it, going back first when one of them is open. */
export async function follow(m: { box: Node_; settle: () => Promise<void> }, page: 'team' | 'checks' | 'settings') {
  const link = (is: (a: Node_) => boolean) => find(m.box, (n) => n.nodeName === 'A' && is(n));
  const back = link((a) => a.textContent === 'Back to the project');
  if (back) { await press(back); await m.settle(); }
  await press(link((a) => (a.attributes.href ?? '').endsWith(`/${page}`)));
  await m.settle();
}

export async function open(t: TestContext, s: ReturnType<typeof setup>, path: string, mode: Mode, width?: number, appearance?: Appearance, whole?: boolean) {
  // At a phone's width the whole app is drawn, so the phone's top and bottom bar are on the page too. `whole` draws it
  // at any width, for the top bar's panels and the live connection.
  const app = whole || (width !== undefined && width < 760);
  const setUp = mode === 'simple' ? 'guided' : 'all';
  // The whole app asks the server who is signed in, so the server has to hold the mode.
  if (app) assert.equal((await s.call('PATCH', '/api/me/prefs', { mode, setup: setUp })).status, 200);
  let show = () => {};
  const router = createMemoryRouter([{ path: '*', element: app ? createElement(App) : createElement(Fragment, null, createElement(AppRoutes), createElement(ToastHost)) }], { initialEntries: [path] });
  function Later() { const [on, set] = useState(false); show = () => set(true); return on ? createElement(RouterProvider, { router }) : null; }
  const m = await mount(t, () => createElement(Later), { width, saved: appearance && { 'vibmngr-appearance': appearance } });
  const asked: string[] = [];
  // From here on the server itself answers; mount() puts the real fetch back when the test ends.
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const r = await s.call(method, url, init?.body ? JSON.parse(String(init.body)) : undefined);
    asked.push(`${method} ${url} ${r.status}`);
    return new Response(JSON.stringify(r.json), { status: r.status });
  }) as typeof fetch;
  // Made after the fetch above, so it counts these requests; the one from mount() does not see them.
  const settle = screenSettler(m.box, { quietMs: 40 });
  await act(async () => { setMe({ user: { id: 'u', name: 'Owner' }, mode, setup: setUp }); show(); });
  await settle();

  /** Judges what is on screen now. `failed` is the section of the step that failed: its words and its one "Try again" are
   *  then expected there, and everything else is judged the same. */
  const check = (where: string, failed?: Node_) => {
    assert.ok(asked.length > 0, `${where}: nothing was asked`);
    assert.deepEqual(asked.filter((a) => Number(a.split(' ').at(-1)) >= 400), [], `${where}: failed requests`);
    assert.equal(els(m.box).filter((n) => n.attributes.role === 'alert').length, 0, `${where}: a failure is on screen`);
    // An "Out of reach" question offers "Try again" as its answer; that one is not about a failed read.
    const questions = tag(m.box, 'ARTICLE').filter((a) => a.attributes['data-state'] === 'needs').flatMap((a) => tag(a, 'BUTTON'));
    const again = buttons(m.box, 'Try again').filter((b) => !questions.includes(b));
    assert.ok(buttons(m.box, 'Check again').every((b) => questions.includes(b)), `${where}: a read offers to be tried again`);
    // The button of a failed read on /setup.
    assert.equal(buttons(m.box, 'Load again').length, 0, `${where}: a read offers to be loaded again`);
    if (failed) {
      assert.equal(again.length, 1, `${where}: the failed step offers one "Try again", and nothing else does`);
      assert.ok(els(failed).includes(again[0]!), `${where}: "Try again" is not in the failed step`);
      assert.ok(els(failed).some((n) => n.attributes.role === 'status' && n.textContent.trim()), `${where}: the failed step does not say what happened`);
    } else assert.equal(again.length, 0, `${where}: a read offers to be tried again`);

    const seen = read(m.box);
    assert.doesNotMatch(seen, /\b(undefined|null|NaN)\b|\[object|Invalid Date|Loading/, where);
    // A code with no words of its own is shown as itself, with this plain text beside it.
    assert.ok(!seen.includes(words('no_such_code').plain), `${where}: a text has no words`);
    assert.doesNotMatch(seen, /\bsample_\w+/, `${where}: a word code`);
    if (mode === 'advanced') return;
    // Sensitive-area file patterns and check commands are shown in Advanced mode only, and nothing is typed here, so
    // the whole text in Simple mode is judged.
    assert.equal(BAD.exec(seen)?.[0], undefined, `${where}: technical text in "${seen.split('\n').find((l) => BAD.test(l))}"`);
    assert.doesNotMatch(seen, /\b[a-z]+(_[a-z]+)+\b/, `${where}: a word code`);
  };
  return { ...m, settle, check, asked };
}
