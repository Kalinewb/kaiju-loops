// One source for the model-strength words: the person's `model_tier` field in the setup schema.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement, find, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { SETUP, TIER_OPTIONS, tierWord } from '../shared/setup-schema.ts';

const { RuleForm } = await import('../web/src/screens/loop/RuleForm.tsx');

test('tierWord gives the schema word for each strength', () => {
  assert.equal(tierWord('small'), 'Lighter');
  assert.equal(tierWord('standard'), 'Standard');
  assert.equal(tierWord('strong'), 'Stronger');
});

test('tierWord is undefined for a value with no word', () => {
  assert.equal(tierWord('huge'), undefined);
  assert.equal(tierWord(undefined), undefined);
});

test('the tier options are the model_tier field\'s own', () => {
  assert.deepEqual(TIER_OPTIONS, SETUP.person.fields.find((f) => f.key === 'model_tier')?.options);
});

test('the rule form offers the schema\'s options, value for value and label for label', async (t) => {
  const m = await mount(t, () => createElement(RuleForm, { people: [{ id: 'p1', name: 'Ada' }], areas: [], onSave: () => null, onClose: () => {} }));
  const select = find(m.box, (n: Node_) => n.nodeName === 'SELECT' && (n.all() as Node_[]).some((o) => o.nodeName === 'OPTION' && o.textContent === 'Their usual'));
  assert.ok(select, 'the strength choice is on the form');
  const shown = (select!.all() as Node_[]).filter((o) => o.nodeName === 'OPTION' && o.textContent !== 'Their usual')
    .map((o) => ({ value: String((o as any).attributes.value ?? (o as any).props?.value), label: o.textContent }));
  assert.deepEqual(shown, TIER_OPTIONS.map((o) => ({ value: String(o.value), label: o.label })));
});
