import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STAGES, assessChange, effectiveStage, rulesFor, sensitiveHits, type Area, type Risk, type Rules, type Stage } from '../shared/risk.ts';

const RISKS: Risk[] = ['low', 'medium', 'high'];

const TABLE: Record<Stage, Rules> = {
  prototype: { tests: 'own', review: 'none', reviewTier: 'standard', merge: 'automatic', tellOwner: false, deploy: 'after_every_merge', mainLineFails: 'keep_going', maxSize: 'any' },
  development: { tests: 'own_and_affected', review: 'ai', reviewTier: 'standard', merge: 'automatic', tellOwner: false, deploy: 'after_clean_batch', mainLineFails: 'stop_and_repair', maxSize: 'M' },
  maintained: { tests: 'full', review: 'ai', reviewTier: 'standard', merge: 'automatic', tellOwner: false, deploy: 'on_release', mainLineFails: 'stop_and_undo', maxSize: 'S' },
};
const expected = (stage: Stage, risk: Risk): Rules =>
  stage === 'maintained' && risk === 'high' ? { ...TABLE[stage], reviewTier: 'strong', tellOwner: true } : TABLE[stage];

const AREAS: Area[] = [
  { name: 'login and tokens', globs: ['server/auth*', 'server/token?.ts'] },
  { name: 'database changes', globs: ['server/migrations/*'] },
  { name: 'deploy scripts', globs: ['deploy/*', '*.service'] },
];

test('the stages, from least to most careful', () => {
  assert.deepEqual([...STAGES], ['prototype', 'development', 'maintained']);
});

test('every cell of the table, at every risk', () => {
  for (const stage of STAGES) for (const risk of RISKS) assert.deepEqual(rulesFor(stage, risk), expected(stage, risk), `${stage} ${risk}`);
});

test('changing a returned set of rules does not change the table', () => {
  rulesFor('prototype', 'low').maxSize = 'S';
  assert.equal(rulesFor('prototype', 'low').maxSize, 'any');
});

test('the glob matcher', () => {
  const cases: [string, string, boolean][] = [
    ['server/db.ts', 'server/db.ts', true],
    ['server/db.ts', 'server/db.tsx', false],
    ['server/db.ts', 'old/server/db.ts', false],
    ['server/db.ts', 'server/dbxts', false],
    ['server/*', 'server/engine/claim.ts', true],
    ['*.sql', 'a/b/c.sql', true],
    ['server/auth*', 'server/auth', true],
    ['v?.ts', 'v1.ts', true],
    ['v?.ts', 'v.ts', false],
    ['v?.ts', 'v12.ts', false],
    ['app/(a)+[b]{c}|^$.ts', 'app/(a)+[b]{c}|^$.ts', true],
    ['./server/db.ts', 'server/db.ts', true],
    ['server/db.ts', './server/db.ts', true],
  ];
  for (const [glob, file, want] of cases) {
    assert.equal(sensitiveHits([file], [{ name: 'x', globs: [glob] }]).length === 1, want, `${glob} on ${file}`);
  }
});

test('several areas hit at once, each with its own files; untouched areas are left out', () => {
  const hits = sensitiveHits(['server/auth.ts', 'server/migrations/002.ts', 'web/src/app.tsx', 'server/token1.ts'], AREAS);
  assert.deepEqual(hits.map((h) => [h.name, h.files]), [
    ['login and tokens', ['server/auth.ts', 'server/token1.ts']],
    ['database changes', ['server/migrations/002.ts']],
  ]);
});

test('no files, no areas or no globs hit nothing', () => {
  assert.deepEqual(sensitiveHits([], AREAS), []);
  assert.deepEqual(sensitiveHits(['server/auth.ts'], []), []);
  assert.deepEqual(sensitiveHits(['server/auth.ts'], [{ name: 'empty', globs: [] }]), []);
});

test('a hit moves the stage up one column, never two, and Maintained stays', () => {
  const cases: [Stage, Stage][] = [['prototype', 'development'], ['development', 'maintained'], ['maintained', 'maintained']];
  for (const [stage, up] of cases) {
    assert.equal(effectiveStage(stage, []), stage);
    assert.equal(effectiveStage(stage, [AREAS[0]!]), up);
    assert.equal(effectiveStage(stage, AREAS), up);
  }
});

test('a change is assessed with and without a hit in every stage and at every risk', () => {
  const up: Record<Stage, Stage> = { prototype: 'development', development: 'maintained', maintained: 'maintained' };
  for (const stage of STAGES) for (const risk of RISKS) {
    const calm = assessChange({ stage, risk, files: ['README.md'], areas: AREAS });
    assert.deepEqual([calm.stage, calm.effective, calm.raised, calm.hits, calm.reason.code], [stage, stage, false, [], 'risk_stage_rules']);
    assert.deepEqual(calm.rules, expected(stage, risk));

    const hit = assessChange({ stage, risk, files: ['deploy/ship.sh'], areas: AREAS });
    assert.deepEqual([hit.stage, hit.effective, hit.raised], [stage, up[stage], stage !== 'maintained']);
    assert.equal(hit.reason.code, stage === 'maintained' ? 'risk_already_highest' : 'risk_raised');
    assert.deepEqual(hit.rules, expected(up[stage], risk));
  }
});

test('an empty file list leaves the stage as it is', () => {
  const a = assessChange({ stage: 'development', risk: 'high', files: [], areas: AREAS });
  assert.equal(a.raised, false);
  assert.deepEqual(a.rules, TABLE.development);
});

test('reasons say why, in both wordings, and only the technical one has paths and globs', () => {
  const files = ['server/auth.ts', 'server/migrations/002.ts', 'deploy/ship.sh'];
  for (const stage of STAGES) for (const touched of [[], files.slice(0, 1), files]) {
    const { reason, hits } = assessChange({ stage, risk: 'high', files: touched, areas: AREAS });
    assert.ok(reason.tech.trim() && reason.plain.trim());
    assert.doesNotMatch(reason.plain, /[/\\*?_\d]|\.(ts|sh)|\b(oracle|gate|lane|runner)\b/i);
    for (const h of hits) {
      assert.ok(reason.plain.includes(h.name), reason.plain);
      for (const detail of [h.name, ...h.globs, ...h.files]) assert.ok(reason.tech.includes(detail), `${detail} in ${reason.tech}`);
    }
  }
});

test('the plain reason in full', () => {
  const plain = (stage: Stage, files: string[]) => assessChange({ stage, risk: 'low', files, areas: AREAS }).reason.plain;
  assert.equal(plain('development', []), 'This change follows the usual rules of the In development stage.');
  assert.equal(plain('prototype', ['server/auth.ts']),
    'This change touches a sensitive area: login and tokens. It is handled with more care, by the rules of the In development stage.');
  assert.equal(plain('maintained', ['server/auth.ts', 'server/migrations/2', 'deploy/x']),
    'This change touches sensitive areas: login and tokens, database changes and deploy scripts. The Maintained stage is already the most careful, so its rules stay.');
});

test('the technical reason names a few files and counts the rest', () => {
  const files = Array.from({ length: 8 }, (_, i) => `deploy/${i}.sh`);
  const { reason } = assessChange({ stage: 'prototype', risk: 'low', files, areas: AREAS });
  assert.match(reason.tech, /deploy\/4\.sh and 3 more$/);
  assert.doesNotMatch(reason.tech, /deploy\/5\.sh/);
});
