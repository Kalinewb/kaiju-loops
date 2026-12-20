// The four appearances: text colours are readable in each (4.5:1), no accent colour, and the app does not look like an AI product.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { contrast } from './helpers/colour-contrast.ts';

const root = new URL('..', import.meta.url).pathname;
const css = readFileSync(join(root, 'web/src/styles/tokens.css'), 'utf8');
const APPEARANCES = ['light', 'dark', 'amoled', 'eink'];

/** The variables of one `.t-name { ... }` block, with `#fff` and `#000` written out in full. */
function block(name: string): Record<string, string> {
  const m = new RegExp(`\\.t-${name} \\{([^}]*)\\}`).exec(css);
  assert.ok(m, `tokens.css has no .t-${name} block`);
  const vars: Record<string, string> = {};
  for (const [, k, v] of m[1].matchAll(/--([\w-]+):\s*([^;]+);/g)) vars[k] = v.trim().replace(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i, '#$1$1$2$2$3$3');
  return vars;
}

// Every pair the markup uses for text: the text tokens on the surfaces, and a state's word on its own tint.
const ON_SURFACES = ['fg', 'mut', 'acc', 'ok', 'warn', 'bad'], SURFACES = ['bg', 'panel', 'sunk'];
const TINTED: [string, string][] = [['ok', 'oks'], ['warn', 'warns'], ['bad', 'bads'], ['acc', 'accs'], ['fg', 'accs'], ['accfg', 'acc']];

for (const name of APPEARANCES) {
  test(`${name}: every text token is at least 4.5:1 on the surface it is used on`, () => {
    const v = block(name);
    for (const f of ON_SURFACES) for (const b of SURFACES) assert.ok(contrast(v[f], v[b]) >= 4.5, `${f} on ${b}: ${contrast(v[f], v[b]).toFixed(2)}`);
    for (const [f, b] of TINTED) assert.ok(contrast(v[f], v[b]) >= 4.5, `${f} on ${b}: ${contrast(v[f], v[b]).toFixed(2)}`);
  });
}

test('there is no accent colour: the filled button, selected tab and focus ring are the ink itself', () => {
  for (const name of ['light', 'dark', 'amoled']) assert.equal(block(name).acc, block(name).fg, name);
  assert.equal(block('eink').acc, block('eink').fg);
});

test('corners are 6 px (2 px in E-ink), and no web font is shipped', () => {
  for (const name of ['light', 'dark', 'amoled']) assert.equal(block(name).r, '6px');
  assert.equal(block('eink').r, '2px');
  assert.match(css, /--font-sans: system-ui, sans-serif;/);
  assert.match(css, /--font-mono: ui-monospace, monospace;/);
  const files = walk(join(root, 'web/public')).map((f) => extname(f));
  assert.equal(files.some((e) => ['.woff', '.woff2', '.ttf', '.otf'].includes(e)), false);
  assert.equal(/@font-face/.test(readFileSync(join(root, 'web/src/styles/index.css'), 'utf8')), false);
});

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]));
}
const TEXT = new Set(['.ts', '.tsx', '.css', '.html', '.js', '.json', '.webmanifest', '.svg']);
const sources = [...walk(join(root, 'web/src')), ...walk(join(root, 'web/public')), join(root, 'web/index.html')]
  .filter((f) => TEXT.has(extname(f)))
  .map((f) => ({ file: relative(root, f), text: readFileSync(f, 'utf8').replace(/%23/g, '#') }));

/** [hue 0-360, saturation 0-1] of an rgb colour. */
function hueSat(r: number, g: number, b: number): [number, number] {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min, l = (max + min) / 2;
  if (d === 0) return [0, 0];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [(h * 60 + 360) % 360, s];
}
const purple = ([h, s]: [number, number]) => h >= 250 && h <= 320 && s > 0.25;

/** Every colour written in a file: hex, rgb(), hsl(). */
function colours(text: string): { found: string; hs: [number, number] }[] {
  const out: { found: string; hs: [number, number] }[] = [];
  for (const [found, hex] of text.matchAll(/#([0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3})\b/gi)) {
    const x = hex.length === 3 ? hex.replace(/./g, '$&$&') : hex;
    out.push({ found, hs: hueSat(parseInt(x.slice(0, 2), 16), parseInt(x.slice(2, 4), 16), parseInt(x.slice(4, 6), 16)) });
  }
  for (const [found, r, g, b] of text.matchAll(/rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/g)) out.push({ found, hs: hueSat(+r, +g, +b) });
  for (const [found, h, s] of text.matchAll(/hsla?\(\s*([\d.]+)(?:deg)?[\s,]+([\d.]+)%/g)) out.push({ found, hs: [+h, +s / 100] });
  return out;
}

test('no purple-range colour (hue 250 to 320, saturation above 25%) anywhere in web/src or web/public', () => {
  const bad = sources.flatMap((s) => colours(s.text).filter((c) => purple(c.hs)).map((c) => `${s.file}: ${c.found}`));
  assert.deepEqual(bad, []);
  assert.ok(colours(css).length > 40, 'the check really read the tokens');
  assert.deepEqual(colours('#8a5cf6').filter((c) => purple(c.hs)).length, 1, 'and it would catch a violet');
});

test('no words or decoration of an AI product in what people read or see', () => {
  const words = /\b(magic|magical|smart|ai-powered|copilot|assistant|with ai)\b|violet|indigo|purple|fuchsia|gradient|shimmer|glow|sparkle|backdrop-blur|blur-|✨|🤖|🪄/i;
  const bad = sources.flatMap((s) => s.text.split('\n').flatMap((line, i) => (words.test(line) ? [`${s.file}:${i + 1}: ${line.trim().slice(0, 80)}`] : [])));
  assert.deepEqual(bad, []);
});
