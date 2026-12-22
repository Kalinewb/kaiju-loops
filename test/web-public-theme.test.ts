// web/public/theme.js really runs here (node:vm), against a fake <html> and a fake localStorage: the saved appearance is on the page before it paints, Dark when nothing valid is saved.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import './helpers/web-harness.ts';
import { APPEARANCES, DEFAULT_APPEARANCE } from '../shared/api.ts';
import { APPEARANCE_KEY } from '../web/src/lib/appearance.ts';

const root = new URL('..', import.meta.url).pathname;
const script = readFileSync(`${root}web/public/theme.js`, 'utf8');

type Stored = { value?: string | null; throws?: boolean };

/** Runs theme.js once; returns the classes left on <html> and the keys it asked localStorage for. */
function run(stored: Stored, startWith: string[] = []) {
  const classes = new Set<string>(startWith);
  const keys: string[] = [];
  const classList = {
    add: (c: string) => { classes.add(c); },
    remove: (c: string) => { classes.delete(c); },
    contains: (c: string) => classes.has(c),
  };
  const localStorage = {
    getItem: (k: string) => {
      keys.push(k);
      if (stored.throws) throw new Error('storage is off');
      return stored.value ?? null;
    },
  };
  runInNewContext(script, { document: { documentElement: { classList } }, localStorage });
  return { classes: [...classes].sort(), keys };
}

test('each saved appearance leaves exactly its own t- class, replacing another one', () => {
  for (const name of APPEARANCES) {
    assert.deepEqual(run({ value: name }).classes, [`t-${name}`]);
    assert.deepEqual(run({ value: name }, ['t-light']).classes, [`t-${name}`], `${name} over t-light`);
    assert.deepEqual(run({ value: name }, ['t-eink', 't-dark']).classes, [`t-${name}`], `${name} over two classes`);
  }
});

test('nothing saved, an unknown value or a failing storage all give Dark', () => {
  const dark = [`t-${DEFAULT_APPEARANCE}`];
  assert.deepEqual(dark, ['t-dark']);
  assert.deepEqual(run({ value: null }).classes, dark);
  assert.deepEqual(run({ value: 'purple' }).classes, dark);
  assert.deepEqual(run({ value: '' }).classes, dark);
  assert.deepEqual(run({ throws: true }).classes, dark);
  assert.deepEqual(run({ value: 'purple' }, ['t-light']).classes, dark);
  assert.deepEqual(run({ throws: true }, ['t-amoled']).classes, dark);
});

test('it reads the same storage key the app saves under', () => {
  assert.equal(APPEARANCE_KEY, 'vibmngr-appearance');
  assert.deepEqual(run({ value: 'light' }).keys, [APPEARANCE_KEY]);
  assert.deepEqual(run({ throws: true }).keys, [APPEARANCE_KEY]);
});

test('index.html loads /theme.js in <head> as a plain blocking script', () => {
  const html = readFileSync(`${root}web/index.html`, 'utf8');
  const head = /<head[^>]*>([\s\S]*?)<\/head>/i.exec(html);
  assert.ok(head, 'index.html has a <head>');
  const tags = [...head[1].matchAll(/<script\b[^>]*>/gi)].map((m) => m[0]).filter((t) => /src\s*=\s*["']\/theme\.js["']/.test(t));
  assert.equal(tags.length, 1, 'exactly one theme.js script in <head>');
  assert.doesNotMatch(tags[0], /\btype\s*=/i, 'not a module');
  assert.doesNotMatch(tags[0], /\b(defer|async)\b/i);
});
