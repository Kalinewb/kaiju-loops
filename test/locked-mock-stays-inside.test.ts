// The mock, so that it cannot be left stuck: a screen stays in its own section, and whatever the model's css says, the list
// of screens stays in sight and can be pressed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkMock, lockedMock, MAX_MOCK_HTML } from '../shared/locked-mock.ts';
import type { Mock, MockScreen } from '../shared/locked-mock.ts';
import { checkLockedPart } from '../shared/locked-page.ts';
import { mockPrompt } from '../server/engine/roles/mock.ts';

const SECRET = 'zebrawords';
const screen = (id: string, html = `<p>${id}</p>`): MockScreen => ({ id, title: `The ${id}`, html });
const mock = (html: string, css = 'p { margin: 0 }'): Mock => ({ css, screens: [screen('home', html), screen('list')], added: [] });

const table = (inner: string) => `<table>${inner}</table>`;
const body = (inner: string) => table(`<tbody>${inner}</tbody>`);
const row = (inner: string) => table(`<tr>${inner}</tr>`);
const select = (inner: string) => `<select>${inner}</select>`;
const element = (tag: string) => (tag === 'input' ? '<input type="text">' : `<${tag}>${SECRET}</${tag}>`);

test('a table or a select that a browser would break apart is refused, with none of its text in the reason', () => {
  const places = [table, body, row, (inner: string) => table(`<thead>${inner}</thead>`)];
  const bad = [
    '<table><section><table></table></section></table>',
    ...places.flatMap((place) => [table(''), element('section'), element('p'), element('input'), '<br>', '</br>', '<hr>', element('textarea'), element('select')].map(place)),
    ...['td', 'th', 'tr', 'thead', 'tbody'].flatMap((tag) => [element(tag), `<div>${element(tag)}</div>`]),
    table(element('td')), body(element('th')), body('<tbody></tbody>'), row('<tr></tr>'), row(`<td>${element('tr')}</td>`),
    select('<input type="text">'), select('<br>'), select('</br>'), select('<hr>'), select(element('section')), select(element('button')), select(element('select')),
    ...['span', 'option', 'textarea'].map((tag) => select(`<option>${element(tag)}</option>`)),
    select('<option><br></option>'), select('<option><input type="text"></option>'),
  ];
  for (const html of bad) {
    const result = checkMock(mock(`${SECRET}${html}`));
    assert.equal(result.ok, false, `${html} got through`);
    const { why } = result as { why: string };
    assert.ok(why.startsWith('mock: ') && why.length < 90 && !why.includes(SECRET), why);
  }
});

test('plain tables and selects pass, and a cell holds anything', () => {
  for (const html of [
    table('<tr><th>a</th><td>b</td></tr>'),
    table('\n <thead><tr><th>a</th></tr></thead>\n <tbody><tr><td>b</td></tr></tbody>\n'),
    row(`<td>${row('<td>inner</td>')}</td>`),
    row('<td><section><ul><li>a</li></ul><p>b<br></p><input type="text"><hr></section></td><th><select><option>a</option></select></th>'),
    select('<option>a</option><option value="b">b</option><option>c</option>'),
  ]) assert.deepEqual(checkMock(mock(html)), { ok: true }, html);
});

const HOSTILE = 'body{display:none!important}nav{height:0;overflow:hidden}section{position:fixed;inset:0}';
const page = lockedMock({ title: 'x', mock: mock('<p>a</p>', HOSTILE), removed: [] });
const css = /<style>([^<]*)<\/style>\n<\/head>/.exec(page)![1]!;

/** The declarations of every rule of ours with exactly this selector. */
const ours = (selector: string) => {
  const own = css.slice(0, css.indexOf(HOSTILE));
  return own.split('\n').filter((line) => line.startsWith(`${selector}{`)).flatMap((line) => line.slice(selector.length + 1, -1).split(';'));
};

test('our rules protect the page, the list of screens, its labels and each screen', () => {
  const seen = ['visibility:visible', 'opacity:1'];
  const moves = ['transform:none', 'translate:none', 'scale:none', 'rotate:none'];
  const pressable = [...seen, ...moves, 'height:auto', 'max-height:none', 'overflow:visible', 'filter:none', 'clip-path:none', 'mask:none', 'pointer-events:auto', 'font-size:16px'];
  const wanted: Record<string, string[]> = {
    'html,body': [...seen, 'display:block', 'position:static', 'transform:none', 'filter:none', 'clip-path:none'],
    '.vm-nav': [...pressable, 'display:flex', 'position:relative', 'inset:auto', 'z-index:2147483647', 'width:auto', 'max-width:none', 'margin:0'],
    '.vm-nav label': [...pressable, 'display:flex', 'min-height:44px', 'min-width:44px'],
    '.vm-screen': ['display:none', 'position:relative', 'inset:auto', 'z-index:0', 'contain:paint', ...moves],
  };
  for (const [selector, declarations] of Object.entries(wanted)) {
    for (const declaration of declarations) assert.ok(ours(selector).includes(`${declaration}!important`), `${selector} ${declaration}`);
  }
});

test('css that would hide or cover the list leaves a page that is still locked, with ours first and the model\'s unchanged', () => {
  assert.ok(css.startsWith('@layer vm-own{\n'));
  assert.ok(css.endsWith(`\n}\n${HOSTILE}`), 'the model\'s css stands after our layer, as written');
  const html = /<body>\n([\s\S]*)\n<\/body>/.exec(page)![1]!;
  assert.deepEqual(checkLockedPart({ html, css }), { ok: true });
});

test('the model is told the rules of a table and a select', () => {
  const prompt = mockPrompt({ idea: 'x', answered: [], summary: { name: 'x', text: 'x' }, look: { name: 'x', line: 'x', css: '', html: '' }, kept: [], removed: [] });
  assert.match(prompt, /In a table, only thead, tbody or tr stand directly, in thead or tbody only tr, and in tr only th or td; these five stand nowhere else\./);
  assert.match(prompt, /A select holds only option, and an option holds no tag\./);
});

test('nested tables at the size limit are judged within a second', () => {
  const open = '<table><tbody><tr><td>';
  const close = '</td></tr></tbody></table>';
  const depth = Math.floor(MAX_MOCK_HTML / (open.length + close.length));
  const deep = open.repeat(depth) + close.repeat(depth);
  const screens = ['a', 'b', 'c', 'd', 'e'].map((id) => screen(id, deep));
  const started = performance.now();
  assert.deepEqual(checkMock({ css: 'p{}', screens, added: [] }), { ok: true });
  assert.ok(performance.now() - started < 1000, `${performance.now() - started} ms`);
});
