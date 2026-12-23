import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_PRESETS, PERSON_TEMPLATES, personFromTemplate } from '../shared/presets.ts';
import { SETUP, TEAM_MAX, validateChange } from '../shared/setup-schema.ts';

const offered = (SETUP.person.fields.find((f) => f.key === 'template')!.options ?? []).map((o) => String(o.value)).filter((v) => v !== 'custom');

test('templates: exactly the ids the schema offers, except custom', () => {
  assert.deepEqual(Object.keys(PERSON_TEMPLATES).sort(), [...offered].sort());
  assert.ok(offered.includes('architect') && offered.includes('compatibility-tester') && offered.includes('flaky-test-hunter'));
});

test('templates: a person made from each one passes the schema, with a number only where the schedule needs one', () => {
  for (const id of offered) {
    const change = personFromTemplate(id);
    // Everything but when the job runs is a setting of a person.
    const { runs: _runs, runs_arg: _arg, ...settings } = change;
    const checked = validateChange('person', settings);
    assert.ok(checked.ok, `${id}: ${JSON.stringify(checked)}`);
    const needs = change.runs === 'every_n_merges' || change.runs === 'every_minutes';
    assert.equal('runs_arg' in change, needs, id);
    assert.equal(change.template, id);
    assert.ok([2, 5, 10].includes(change.spend_share as number), id);
    assert.ok(String(change.job_line).endsWith('.') && !String(change.job_line).includes('\n'), id);
  }
  const over = personFromTemplate('engineer', { name: 'Ada', runs: 'every_minutes' });
  assert.equal(over.name, 'Ada');
  assert.equal(over.runs_arg, 10);
  const { runs: _runs, runs_arg: _arg, ...asked } = over;
  assert.ok(validateChange('person', asked).ok);
  assert.equal('runs_arg' in personFromTemplate('qa-tester', { runs: 'daily' }), false);
  assert.throws(() => personFromTemplate('nobody'));
});

test('templates: the security auditor line is the one in the screen text, and engineers build code', () => {
  assert.equal(PERSON_TEMPLATES['security-auditor'].job_line, 'Check every change for security problems: secrets, missing permission checks, unsafe input.');
  assert.equal(PERSON_TEMPLATES['engineer'].may, 'code');
  for (const id of ['reviewer', 'qa-tester', 'security-auditor', 'accessibility-auditor', 'performance-auditor', 'polish-auditor', 'feature-designer']) {
    assert.notEqual(PERSON_TEMPLATES[id].may, 'code', id);
  }
});

test('presets: the seven of the screens, with their words', () => {
  assert.deepEqual(BUILTIN_PRESETS.map((p) => [p.name, p.line]), [
    ['Prototype crew', 'Get something working. No review, light tests.'],
    ['Product team', 'Build features with review and testing.'],
    ['Maintenance team', 'Keep a live product healthy. Small, safe changes.'],
    ['Stabilise', 'No new features. Find and fix bugs.'],
    ['Release push', 'Finish a fixed list by a date.'],
    ['Audit only', 'Nobody changes code. Auditors file what they find.'],
    ['Library', 'A package others build on.'],
  ]);
});

test('presets: known people once each, a count of 1 to the most, and the schema accepts each', () => {
  for (const p of BUILTIN_PRESETS) {
    const seen = new Set<string>();
    for (const m of p.people) {
      assert.ok(PERSON_TEMPLATES[m.template], `${p.id}: ${m.template}`);
      assert.ok(!seen.has(m.template), `${p.id}: ${m.template} twice`);
      seen.add(m.template);
      assert.ok(Number.isInteger(m.count) && m.count >= 1 && m.count <= TEAM_MAX);
    }
    assert.ok(validateChange('preset', { name: p.name, line: p.line, people: p.people }).ok, p.id);
  }
});

test('presets: only a team with engineers has anyone who may change code, and Audit only has nobody', () => {
  for (const p of BUILTIN_PRESETS) {
    const changesCode = p.people.some((m) => PERSON_TEMPLATES[m.template].may === 'code');
    if (changesCode) assert.ok(p.people.some((m) => m.template === 'engineer'), p.id);
  }
  const audit = BUILTIN_PRESETS.find((p) => p.id === 'audit-only')!;
  assert.ok(audit.people.every((m) => PERSON_TEMPLATES[m.template].may !== 'code'));
});

test('presets: one of each person stays within the whole spend', () => {
  for (const p of BUILTIN_PRESETS) {
    const sum = p.people.reduce((n, m) => n + PERSON_TEMPLATES[m.template].spend_share, 0);
    assert.ok(sum <= 100, `${p.id}: ${sum}`);
  }
});

test('presets: ids are unique and safe as keys', () => {
  const ids = BUILTIN_PRESETS.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.match(id, /^[a-z]+(-[a-z]+)*$/);
});

test('presets: no text names a model or a command', () => {
  const texts = [
    ...BUILTIN_PRESETS.flatMap((p) => [p.name, p.line]),
    ...Object.values(PERSON_TEMPLATES).flatMap((t) => [t.name, t.job_line, t.instructions]),
  ];
  for (const t of texts) {
    assert.doesNotMatch(t, /\b(haiku|sonnet|opus|claude|gpt|gemini|llama|anthropic|openai)\b/i, t);
    assert.doesNotMatch(t, /\b(npm|npx|git|sudo|node|bash|curl)\b|`|\$ /i, t);
  }
});
