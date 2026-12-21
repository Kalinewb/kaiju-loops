// E-ink tells state by line style; the owner's one question ("Needs you") gets a style no other state uses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createElement, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { outsideLayers } from './helpers/css.ts';

const css = readFileSync(new URL('../web/src/styles/index.css', import.meta.url), 'utf8');
const free = outsideLayers(css);
const rule = (state: string) => new RegExp(`\\.t-eink \\[data-state="${state}"\\]\\s*\\{([^}]*)\\}`).exec(free)?.[1] ?? '';
const style = (state: string) => /border-style:\s*(\w+)/.exec(rule(state))?.[1];

test('the needs rule exists outside every layer, written once', () => {
  assert.ok(rule('needs'), 'a rule for needs sits outside every @layer');
  assert.equal(css.split('.t-eink [data-state="needs"]').length, 2, 'needs is written once');
});

test('the needs line is dotted and at least 3 px wide', () => {
  assert.equal(style('needs'), 'dotted');
  assert.ok(Number(/border-width:\s*(\d+)px/.exec(rule('needs'))?.[1]) >= 3, 'a dotted line needs 3 px or more');
});

test('the four E-ink states have four different border styles', () => {
  const styles = ['moving', 'waiting', 'failed', 'needs'].map(style);
  assert.ok(styles.every(Boolean), 'every state has a border style');
  assert.equal(new Set(styles).size, 4);
});

test('a drawn StatusLine with state needs keeps its data-state and its words', async (t) => {
  const { StatusLine } = await import('../web/src/components/StatusLine.tsx');
  const m = await mount(t, () => createElement(StatusLine, { state: 'needs', why: 'Because.', children: 'Pick one' }), { me: null });
  const line = (m.box.all() as Node_[]).find((n) => n.attributes['data-state'] === 'needs');
  assert.ok(line, 'needs keeps its data-state');
  assert.ok(line.textContent.includes('Needs you'));
});
