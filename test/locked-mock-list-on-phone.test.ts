// The mock on a phone: whatever the model's css says, the labels of the list of screens keep their words and stay on a
// narrow screen. The look still chooses the colours, the fonts and the rounded corners.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkMock, lockedMock } from '../shared/locked-mock.ts';
import type { Mock } from '../shared/locked-mock.ts';
import { checkLockedPart } from '../shared/locked-page.ts';

const PAGE = ['html', 'body'];
const LIST = ['.vm-nav', '.vm-nav label'];
const mock = (css: string): Mock => ({ css, screens: ['home', 'list'].map((id) => ({ id, title: `The ${id}`, html: `<p>${id}</p>` })), added: [] });

/** The finished page of a mock with this css: its styles, what stands in its body, and the rules of our layer. */
function finished(modelCss: string) {
  const page = lockedMock({ title: 'x', mock: mock(modelCss), removed: [] });
  const css = /<style>([^<]*)<\/style>\n<\/head>/.exec(page)![1]!;
  const html = /<body>\n([\s\S]*)\n<\/body>/.exec(page)![1]!;
  assert.ok(css.startsWith('@layer vm-own{\n'));
  assert.ok(css.endsWith(`\n}\n${modelCss}`), 'the model\'s css stands after our layer, as written');
  const layer = css.slice('@layer vm-own{\n'.length, -`\n}\n${modelCss}`.length);
  const rules = layer.split('\n').map((line) => {
    const [, selectors, body] = /^([^{]+)\{(.*)\}$/.exec(line)!;
    return { selectors: selectors!.split(','), declarations: body!.split(';') };
  });
  return { css, html, rules };
}

/** What a browser takes of our layer for this selector: the last declaration of each property. */
const taken = (selector: string) => new Map(finished('p { margin: 0 }').rules.filter((r) => r.selectors.includes(selector))
  .flatMap((r) => r.declarations).map((d) => [d.slice(0, d.indexOf(':')), d.slice(d.indexOf(':') + 1)]));
const has = (selector: string, wanted: Record<string, string>) => {
  const found = taken(selector);
  for (const [property, value] of Object.entries(wanted)) assert.equal(found.get(property), `${value}!important`, `${selector} ${property}`);
};

const words = { 'font-size-adjust': 'none', 'word-spacing': 'normal', content: 'normal', 'white-space': 'normal', 'overflow-wrap': 'anywhere' };

test('the page has no columns, minimum size, padding or border of the look', () => {
  for (const selector of PAGE) has(selector, { columns: 'auto', 'min-width': '0', 'min-height': '0', padding: '0', border: '0' });
});

test('the list of screens wraps and has our own spacing', () => {
  has('.vm-nav', { 'flex-wrap': 'wrap', gap: '8px', padding: '8px', 'border-width': '0', 'min-width': '0', 'min-height': '0', columns: 'auto', ...words });
});

test('a label keeps its words and a target of 44px', () => {
  has('.vm-nav label', { 'border-width': '1px', 'min-width': '44px', 'min-height': '44px', padding: '0 12px', ...words });
});

test('css that would hide the words or push a label off a narrow screen still passes and leaves a locked page', () => {
  const ways = [
    'nav label{font-size-adjust:0!important}',
    'body{columns:100!important}',
    'nav label{word-spacing:9999px!important}',
    'nav label{content:linear-gradient(transparent,transparent)!important}',
    'nav{flex-wrap:nowrap!important}',
    'nav label{white-space:nowrap!important}',
    'html,body,nav{gap:9999px!important;padding:9999px!important;border:9999px solid!important;min-width:9999px!important}',
  ];
  for (const css of [...ways, ways.join('\n')]) {
    assert.deepEqual(checkMock(mock(css)), { ok: true }, css);
    const page = finished(css);
    assert.deepEqual(checkLockedPart({ html: page.html, css: page.css }), { ok: true }, css);
  }
});

test('the look keeps the colours, backgrounds, fonts and rounded corners', () => {
  for (const { selectors, declarations } of finished('p { margin: 0 }').rules) {
    for (const declaration of declarations) {
      if (declaration.endsWith('!important')) assert.doesNotMatch(declaration, /^(color|background[a-z-]*|font-family|font|border-radius):/, selectors.join());
    }
  }
});
