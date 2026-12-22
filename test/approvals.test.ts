import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APPROVAL_KINDS, DEFAULT_APPROVALS, needsApproval, readApprovals, type ApprovalKind } from '../shared/approvals.ts';
import type { Risk } from '../shared/risk.ts';

const RISKS: Risk[] = ['low', 'medium', 'high'];

test('the kinds and the default', () => {
  assert.deepEqual([...APPROVAL_KINDS], ['every_change', 'high_risk', 'sensitive_area']);
  assert.deepEqual([...DEFAULT_APPROVALS], ['high_risk']);
});

const READS: Array<[string, unknown, ApprovalKind[]]> = [
  ['empty list is off', '[]', []],
  ['one known word', '["high_risk"]', ['high_risk']],
  ['not json', 'not json', ['high_risk']],
  ['json that is not a list', '{"a":1}', ['high_risk']],
  ['only unknown words', '["nope"]', ['high_risk']],
  ['order and repeats', '["sensitive_area","high_risk","high_risk"]', ['high_risk', 'sensitive_area']],
  ['unknown words dropped', '["nope","every_change"]', ['every_change']],
  ['parsed empty list', [], []],
  ['parsed list', ['sensitive_area'], ['sensitive_area']],
  ['null', null, ['high_risk']],
  ['undefined', undefined, ['high_risk']],
  ['a number', 3, ['high_risk']],
  ['a json string that is not a list', '"high_risk"', ['high_risk']],
];
for (const [name, stored, want] of READS) {
  test(`readApprovals: ${name}`, () => assert.deepEqual(readApprovals(stored), want));
}

test('readApprovals gives a copy of the default, not the shared list', () => {
  const a = readApprovals('nope');
  a.push('every_change');
  assert.deepEqual([...DEFAULT_APPROVALS], ['high_risk']);
});

const CASES: Array<[ApprovalKind[], (risk: Risk, sensitive: boolean) => ApprovalKind | null]> = [
  [[], () => null],
  [['every_change'], () => 'every_change'],
  [['high_risk'], (r) => (r === 'high' ? 'high_risk' : null)],
  [['sensitive_area'], (_r, s) => (s ? 'sensitive_area' : null)],
  [['high_risk', 'sensitive_area'], (r, s) => (r === 'high' ? 'high_risk' : s ? 'sensitive_area' : null)],
  [['sensitive_area', 'high_risk'], (r, s) => (r === 'high' ? 'high_risk' : s ? 'sensitive_area' : null)],
  [['every_change', 'high_risk', 'sensitive_area'], () => 'every_change'],
];
for (const [kinds, expected] of CASES) {
  for (const risk of RISKS) {
    for (const sensitive of [false, true]) {
      test(`needsApproval ${JSON.stringify(kinds)} risk=${risk} sensitive=${sensitive}`, () => {
        assert.equal(needsApproval(kinds, { risk, sensitive }), expected(risk, sensitive));
      });
    }
  }
}
