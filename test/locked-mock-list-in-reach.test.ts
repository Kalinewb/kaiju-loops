// The mock, so that the list of screens is always in reach: nothing the model's css says can lie over it, shrink the page or
// move the list and its labels away. The look may still restyle colours, borders, gaps, fonts and the padding of the page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkMock, lockedMock } from '../shared/locked-mock.ts';
import type { Mock } from '../shared/locked-mock.ts';
import { checkLockedPart } from '../shared/locked-page.ts';

const PAGE = ['html', 'body'];
const LIST = ['.vm-nav', '.vm-nav label'];
const mock = (css: string): Mock => ({ css, screens: ['home', 'list'].map((id) => ({ id, title: `The ${id}`, html: `<p>${id}</p>` })), added: [] });

/** The finished page of a mock with this css: its styles, what stands in its body, and our layer before the model's css. */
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

/** What our layer declares for this selector. */
const declared = (selector: string) => finished('p { margin: 0 }').rules.filter((r) => r.selectors.includes(selector)).flatMap((r) => r.declarations);
const has = (selector: string, declarations: string[]) => {
  const found = declared(selector);
  for (const declaration of declarations) assert.ok(found.includes(`${declaration}!important`), `${selector} ${declaration}`);
};

const shared = [
  'height:auto', 'max-height:none', 'width:auto', 'max-width:none', 'margin:0', 'overflow:visible', 'float:none', 'contain:none',
  'content-visibility:visible', 'zoom:1', 'translate:none', 'scale:none', 'rotate:none', 'mask:none', 'offset-path:none',
];
const words = ['container-type:normal', 'text-indent:0', 'letter-spacing:normal', 'line-height:1.4', 'writing-mode:horizontal-tb', 'interactivity:auto'];

test('the page cannot be cut off, shrunk or moved away', () => {
  for (const selector of PAGE) has(selector, shared);
});

test('the list of screens and its labels keep their place, size and words', () => {
  for (const selector of LIST) has(selector, [...shared, ...words]);
  has('.vm-nav label', ['position:static', 'inset:auto']);
});

test('nothing is drawn before or after the page, the list, its labels and the inputs', () => {
  for (const selector of [...PAGE, ...LIST, 'input.vm-go']) {
    for (const part of ['::before', '::after']) has(`${selector}${part}`, ['display:none']);
  }
});

test('every declaration of ours for the page and the list wins, except what the look may restyle', () => {
  const free = ['flex-wrap', 'gap', 'padding', 'align-items', 'justify-content', 'border', 'border-radius', 'cursor'];
  const rules = finished('p { margin: 0 }').rules.filter((r) => r.selectors.some((s) => /html|body|\.vm-nav/.test(s)));
  assert.ok(rules.length >= 4);
  for (const { selectors, declarations } of rules) {
    for (const declaration of declarations) {
      assert.ok(declaration.endsWith('!important') || free.includes(declaration.split(':')[0]!), `${selectors.join()} ${declaration}`);
    }
  }
});

test('css that would cover, shrink or move away the list still passes, stands unchanged and leaves a locked page', () => {
  const over = '{content:"x";position:fixed;inset:0;z-index:2147483647}';
  const hostile = [
    ...['body::after', 'html::before', 'nav::after', 'nav label::after'].map((s) => `${s}${over}`),
    'html,body{height:0;overflow:hidden}',
    ...['contain:strict', 'margin:-9999px', 'translate:-200vw', 'scale:0', 'rotate:180deg', 'mask:linear-gradient(transparent,transparent)']
      .map((d) => `html,body{${d}!important}`),
    ...['position:absolute;left:-9999px', 'margin:-9999px', 'float:right', 'text-indent:-9999px', 'content-visibility:hidden', 'zoom:0.01', 'offset-path:path("M -999 -999 L -998 -998")']
      .map((d) => `label{${d}!important}`),
  ];
  for (const css of [...hostile, hostile.join('\n')]) {
    assert.deepEqual(checkMock(mock(css)), { ok: true }, css);
    const page = finished(css);
    assert.deepEqual(checkLockedPart({ html: page.html, css: page.css }), { ok: true }, css);
  }
});

test('a plain mock has a label for each screen and the rule that shows it', () => {
  const page = finished('p { margin: 0 }');
  for (const id of ['home', 'list']) {
    assert.ok(page.html.includes(`<label for="vm-go-${id}">The ${id}</label>`), id);
    has(`[id="vm-go-${id}"]:checked~[id="vm-screen-${id}"]`, ['display:block']);
  }
});
