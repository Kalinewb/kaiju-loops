// A part of a page written by a model: only what is listed gets through, and the whole page forbids loading and running.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkLockedPart, lockedDocument } from '../shared/locked-page.ts';

const TAGS = 'header main footer nav section article aside div span p h1 h2 h3 h4 ul ol li dl dt dd strong em small br hr table thead tbody tr th td button label input textarea select option figure figcaption'.split(' ');
const ATTRIBUTES = 'class id for type value placeholder rows checked disabled name title role colspan rowspan aria-label aria-labelledby aria-hidden'.split(' ');
const TYPES = 'text search email number date time checkbox radio range'.split(' ');
const CSS = 'body { margin: 0; color: #222 } .card > p::before { content: "→ " } @media (min-width: 400px) { div { display: grid } }';

const html = (part: string) => checkLockedPart({ html: part, css: '' });
const css = (part: string) => checkLockedPart({ html: '<p>x</p>', css: part });

test('every allowed tag and attribute passes', () => {
  for (const tag of TAGS) {
    for (const part of [`<${tag}>`, `<${tag}>words</${tag}>`, `<${tag} />`, `<${tag}/>`, `<${tag} class="a b">x</${tag} >`]) assert.deepEqual(html(part), { ok: true }, part);
  }
  for (const name of ATTRIBUTES) assert.deepEqual(html(`<div ${name}="x">y</div>`), { ok: true }, name);
  for (const type of TYPES) assert.deepEqual(html(`<input type="${type}">`), { ok: true }, type);
  assert.deepEqual(html('<input type="checkbox" checked disabled>'), { ok: true });
  assert.deepEqual(html('<p title="more > less">Tom &amp; Jo, 3 &lt; 4, 5 > 2, a="b" onclick=x</p>'), { ok: true });
  assert.deepEqual(html('<div\n\tclass = "a"\r\n  id="b"\f>x</div>'), { ok: true });
  assert.deepEqual(checkLockedPart({ html: '<main><h1>Hi</h1></main>', css: CSS }), { ok: true });
  assert.deepEqual(checkLockedPart({ html: '', css: '' }), { ok: true });
});

const SECRET = 'zebrawords';
const refused = (result: ReturnType<typeof checkLockedPart>, label: string) => {
  assert.equal(result.ok, false, `${label} got through`);
  const { why } = result as { why: string };
  assert.ok(why.length > 0 && why.length < 80, why);
  assert.ok(!why.includes(SECRET), `the reason repeats the page: ${why}`);
};

test('anything that is not listed is refused', () => {
  const parts = [
    `<script>${SECRET}()</script>`, `<style>${SECRET}{}</style>`, `<a href="https://${SECRET}">x</a>`, `<a>${SECRET}</a>`, `<img src="${SECRET}">`,
    `<svg onload="${SECRET}()"></svg>`, `<iframe srcdoc="${SECRET}"></iframe>`, `<form action="/${SECRET}">`, `<meta http-equiv="refresh" content="0;url=${SECRET}">`,
    `<link rel="stylesheet" href="${SECRET}">`, `<base href="${SECRET}">`, `<${SECRET}>x`, `<div:${SECRET}>`, `<div-${SECRET}>`, '<html>', '<body>', '</body>', `</${SECRET}>`,
    `<div onclick="${SECRET}()">`, `<input type="text" onfocus="${SECRET}">`, `<div style="${SECRET}">`, `<div data-${SECRET}="x">`, `<button formaction="${SECRET}">`, `<input autofocus value="${SECRET}">`,
    `<div class='${SECRET}'>`, `<div class=${SECRET}>`, `<div class="${SECRET}>`, `<div class>${SECRET}</div>`, `<div class= >`, `<div class="a"id="b">`, `<div/class="${SECRET}">`, `<div aria-="x">`,
    `<SCRIPT>${SECRET}</SCRIPT>`, `<ScRiPt>`, `<DIV>`, '<Div>x</div>', '<div>x</DIV>', `<div CLASS="x">`, `<div onClick="${SECRET}">`, `<input TYPE="image">`, '<input type="TEXT">',
    `<input type="image">`, `<input type="password">`, `<input type="submit">`, `<input type="&#116;ext">`, `<input type="text" type="file">`, `<input type="">`,
    `<!-- ${SECRET} -->`, '<!--', '<!doctype html>', `<?${SECRET}?>`, '<![CDATA[x]]>',
    '<', `a < ${SECRET}`, '<<div>', '< div>', '</ div>', '</>', '<1>', `<div`, `<div class="x"`, `</div`, `<p>x</p><div ${SECRET}`, '<div /x>',
    `<div\u00a0class="x">`, `<div\u000bclass="x">`, `<div title="<script>">`, `<textarea><div title="</textarea><script>">`,
  ];
  for (const part of parts) refused(html(part), JSON.stringify(part));
});

test('css that loads or runs anything is refused, however it is written', () => {
  const words = ['url(', 'image-set(', '-webkit-image-set(', 'src(', 'expression(', '@import', '@font-face', '@namespace'];
  for (const word of words) {
    const middle = Math.ceil(word.length / 2);
    const [start, rest, end] = [word.slice(0, middle), word.slice(middle, -1), word.slice(-1)];
    for (const written of [
      word, word.toUpperCase(), `${word[0]}${word.slice(1).toUpperCase()}`,
      `${start} ${rest}${end}`, `${start}${rest} \n\t${end}`, `${start}/* ${SECRET} */${rest}${end}`, `${start}${rest}/**/${end}`,
      `${start} /* a */ \r\n /* b * / */ ${rest}\f${end}`,
    ]) refused(css(`p { a: ${written} "${SECRET}" }`), JSON.stringify(written));
  }
  refused(css(`p::after { content: "/*" } p { background: url(//${SECRET}) } /* */`), 'a comment start inside a text');
  refused(css(`p { content: "/*"; background: url(${SECRET})`), 'a comment that is never closed');
  refused(css(`</style><script>${SECRET}</script>`), 'a "<"');
  refused(css(`p::after { content: "<" }`), 'a "<" in a text');
  refused(css(`p { background: \\75rl(${SECRET}) }`), 'a backslash');
  refused(css('@\\69mport "x";'), 'an escaped import');
});

test('the whole page has the policy first in its head and an escaped title', () => {
  const page = lockedDocument({ title: `A </title><script>"x" & 'y'`, html: '<main><p>Hello there</p></main>', css: '.x { margin: 0 }' });
  assert.match(page, /^<!doctype html>\n<html lang="en">\n<head>\n<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">\n/);
  assert.match(page, /<title>A &#60;\/title&#62;&#60;script&#62;&#34;x&#34; &#38; &#39;y&#39;<\/title>/);
  assert.doesNotMatch(page, /<script/);
  assert.match(page, /font-family:system-ui/);
  assert.match(page, /<style>\.x \{ margin: 0 \}<\/style>\n<\/head>\n<body>\n<main><p>Hello there<\/p><\/main>\n<\/body>\n<\/html>$/);
});

test('a refused part throws, without the page\'s text', () => {
  for (const part of [{ html: `<script>${SECRET}</script>`, css: '' }, { html: '<p>x</p>', css: `@import "${SECRET}";` }]) {
    assert.throws(() => lockedDocument({ title: 'x', ...part }), (e: Error) => /locked page refused/.test(e.message) && !e.message.includes(SECRET));
  }
});

test('a very long bad page is judged quickly', () => {
  const started = performance.now();
  refused(html('<'.repeat(12000)), 'only "<"');
  refused(html(`<div${' '.repeat(12000)}`), 'white space in a tag');
  refused(html(`<div${' a'.repeat(6000)}`), 'many attributes');
  refused(html(`<div class${' '.repeat(12000)}x`), 'white space after a name');
  refused(css(`${'/*'.repeat(6000)}url(`), 'many comment starts');
  assert.ok(performance.now() - started < 1000);
});
