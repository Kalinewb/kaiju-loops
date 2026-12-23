// The locked frame, the only place a page a model wrote is shown: nothing in it runs or loads, a part that is not allowed
// is not shown at all, and no other place in the web app can show such a page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { TestContext } from 'node:test';
import { createElement, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LockedFrame } = await import('../web/src/components/LockedFrame.tsx');

const PART = { title: 'Example: Paper', html: '<main><h1>Recipes</h1><button>Add</button></main>', css: 'h1 { margin: 0 }' };

const draw = async (t: TestContext, part: typeof PART) => mount(t, () => createElement(LockedFrame, part));
const frames = (box: Node_) => (box.all() as Node_[]).filter((n) => n.nodeName === 'IFRAME');
/** The attributes as a browser names them: HTML does not tell `srcDoc` from `srcdoc`. */
const attributes = (n: Node_) => Object.fromEntries(Object.entries(n.attributes).map(([k, v]) => [k.toLowerCase(), v]));

test('the frame is fully sandboxed and carries the whole locked page', async (t) => {
  const m = await draw(t, PART);
  assert.equal(frames(m.box).length, 1);
  const a = attributes(frames(m.box)[0]!);
  assert.equal(a.sandbox, '');
  assert.ok(a.srcdoc!.startsWith('<!doctype html>'));
  assert.ok(a.srcdoc!.includes("default-src 'none'"));
  assert.ok(a.srcdoc!.includes(PART.html));
  assert.ok(!('src' in a));
  assert.ok(!('allow' in a));
  assert.equal(a.referrerpolicy, 'no-referrer');
  assert.equal(a.title, PART.title);
});

for (const [name, part] of [
  ['a script', { ...PART, html: '<script>fetch("/api/me")</script>' }],
  ['a handler', { ...PART, html: '<button onclick="go()">Go</button>' }],
  ['styles that load a file', { ...PART, css: 'body { background: url(x.png) }' }],
] as const) {
  test(`a part with ${name} draws no frame and says so`, async (t) => {
    const m = await draw(t, part);
    assert.equal(frames(m.box).length, 0);
    assert.equal(m.view(), 'This example cannot be shown.');
  });
}

test('no other place in the web app draws a frame or puts html into our own page', () => {
  const root = new URL('../web/src', import.meta.url).pathname;
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []));
  const sources = files(root).map((f) => [relative(root, f), readFileSync(f, 'utf8')] as const);
  assert.ok(sources.length > 0, 'found no files to scan');
  const framing = sources.flatMap(([f, s]) => [...s.matchAll(/<iframe\b|['"`]iframe['"`]/gi)].map(() => f));
  assert.deepEqual(framing, ['components/LockedFrame.tsx']);
  assert.deepEqual(sources.filter(([, s]) => /dangerouslySetInnerHTML|\.(?:inner|outer)HTML\b|insertAdjacentHTML/.test(s)).map(([f]) => f), []);
});
