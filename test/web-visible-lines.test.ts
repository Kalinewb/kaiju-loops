// What a person must be able to see: E-ink state lines, the keyboard ring on the chosen option, the outline of fields.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createElement, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { contrast } from './helpers/colour-contrast.ts';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const css = read('web/src/styles/index.css');
const tokens = read('web/src/styles/tokens.css');

/** The CSS with every `@layer name { ... }` block cut out, so what is left is outside every layer. */
function outsideLayers(src: string): string {
  let out = '', i = 0;
  while (i < src.length) {
    const at = src.slice(i).search(/@layer\s+\w+\s*\{/) < 0 ? -1 : i + src.slice(i).search(/@layer\s+\w+\s*\{/);
    if (at < 0) { out += src.slice(i); break; }
    out += src.slice(i, at);
    const open = src.indexOf('{', at);
    let depth = 1, j = open + 1;
    while (depth > 0 && j < src.length) { if (src[j] === '{') depth++; else if (src[j] === '}') depth--; j++; }
    i = j;
  }
  return out;
}

test('E-ink: moving is solid, waiting is dashed, failed is a double line of at least 3 px, all outside every layer', () => {
  const free = outsideLayers(css);
  const rule = (state: string) => new RegExp(`\\.t-eink \\[data-state="${state}"\\]\\s*\\{([^}]*)\\}`).exec(free)?.[1] ?? '';
  assert.match(rule('moving'), /border-style:\s*solid/);
  assert.match(rule('waiting'), /border-style:\s*dashed/);
  const failed = rule('failed');
  assert.match(failed, /border-style:\s*double/);
  assert.ok(Number(/border-width:\s*(\d+)px/.exec(failed)?.[1]) >= 3, 'a double line needs 3 px or more');
  for (const s of ['moving', 'waiting', 'failed']) assert.equal(css.split(`[data-state="${s}"]`).length, 2, `${s} is written once`);
});

test('a drawn StatusLine has no inline border width and keeps its data-state and its word', async (t) => {
  const { StatusLine } = await import('../web/src/components/StatusLine.tsx');
  for (const [state, word] of [['moving', 'Moving'], ['waiting', 'Waiting'], ['failed', 'Failed'], ['needs', 'Needs you']] as const) {
    const m = await mount(t, () => createElement(StatusLine, { state, why: 'Because.', children: 'Building' }), { me: null });
    const line = (m.box.all() as Node_[]).find((n) => n.attributes['data-state'] === state);
    assert.ok(line, `${state} keeps its data-state`);
    assert.ok(line.textContent.includes(word), `${state} keeps its word`);
    assert.ok(!(line as any).style.borderWidth, 'no inline border width');
    assert.ok(!/border-width/i.test(line.attributes.style ?? ''), 'no style attribute with a border width');
  }
});

test('a chosen Segmented option draws its keyboard ring in --accfg, not --acc', () => {
  const src = read('web/src/components/Segmented.tsx');
  assert.match(src, /has-checked:has-focus-visible:outline-accfg/);
  assert.match(src, /has-focus-visible:outline-acc(?![\w-])/, 'an option that is not chosen keeps the --acc ring');
});

const APPEARANCES = ['light', 'dark', 'amoled', 'eink'];
const full = (h: string) => h.replace(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i, '#$1$1$2$2$3$3');
function block(name: string): Record<string, string> {
  const m = new RegExp(`\\.t-${name} \\{([^}]*)\\}`).exec(tokens);
  assert.ok(m, `no .t-${name}`);
  const v: Record<string, string> = {};
  for (const [, k, x] of m[1].matchAll(/--([\w-]+):\s*([^;]+);/g)) v[k] = full(x.trim());
  return v;
}
const hex = (n: number[]) => '#' + n.map((c) => Math.round(c).toString(16).padStart(2, '0')).join('');
const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

for (const name of APPEARANCES) {
  test(`${name}: the field outline is at least 3:1 on the page and on a panel`, () => {
    const share = Number(/--field:\s*color-mix\(in srgb,\s*var\(--mut\)\s*(\d+)%,\s*var\(--bg\)\)/.exec(tokens)?.[1]) / 100;
    assert.ok(share > 0 && share <= 1, '--field is a mix of --mut into --bg');
    const v = block(name), a = rgb(v.mut), b = rgb(v.bg);
    const field = hex(a.map((c, i) => c * share + b[i] * (1 - share)));
    for (const on of ['bg', 'panel']) assert.ok(contrast(field, v[on]) >= 3, `field on ${on}: ${contrast(field, v[on]).toFixed(2)}`);
  });
}
