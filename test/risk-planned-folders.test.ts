import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessChange, sensitiveHits, type Area } from '../shared/risk.ts';

const AUTH: Area = { name: 'login and tokens', globs: ['server/auth*'] };
const hitBy = (entry: string, area: Area = AUTH) => sensitiveHits([entry], [area]).length === 1;

test('a planned folder or folder glob hits an area inside it', () => {
  for (const entry of ['server', 'server/', 'server/*', 'server/**', './server', 'server/a*', '*', '**']) {
    assert.equal(hitBy(entry), true, entry);
  }
});

test('the hit lists the planned entry as it was given', () => {
  const [hit] = sensitiveHits(['server/', 'web/**'], [AUTH]);
  assert.deepEqual(hit?.files, ['server/']);
  assert.deepEqual(hit?.name, 'login and tokens');
});

test('folders and globs outside the area do not hit', () => {
  for (const entry of ['web/**', 'web', 'serv', 'serv/', 'server-old', 'server-old/*', 'server/other*', 'server/x/*', '/', '']) {
    assert.equal(hitBy(entry), false, entry);
  }
});

test('two globs hit only when some path matches both', () => {
  assert.equal(hitBy('server/au?h*'), true);
  assert.equal(hitBy('*/auth.ts'), true);
  assert.equal(hitBy('server/*/x'), true);
  assert.equal(hitBy('server/x*/y'), false);
  assert.equal(hitBy('web/*'), false);
  assert.equal(hitBy('*.md'), true);
  assert.equal(hitBy('docs/*.md'), false);
  assert.equal(hitBy('s?rver/auth?'), true);
  assert.equal(hitBy('serve?'), false);
  assert.equal(hitBy('deploy/*', { name: 'deploy', globs: ['server/*'] }), false);
});

test('a real file is not taken for a folder against a suffix glob', () => {
  const service: Area = { name: 'deploy scripts', globs: ['*.service'] };
  assert.equal(hitBy('README.md', service), false);
  assert.equal(hitBy('server', service), false);
  assert.equal(hitBy('deploy/app.service', service), true);
  assert.equal(hitBy('deploy/*', service), true);
});

test('a folder also hits an area glob with no wildcard under it', () => {
  const keys: Area = { name: 'keys', globs: ['server/keys/private.pem'] };
  assert.equal(hitBy('server', keys), true);
  assert.equal(hitBy('server/keys/', keys), true);
  assert.equal(hitBy('server/keys', keys), true);
  assert.equal(hitBy('server/key', keys), false);
});

test('current literal matches stay', () => {
  assert.equal(hitBy('server/auth.ts'), true);
  assert.equal(hitBy('server/auth/login.ts'), true);
  assert.equal(hitBy('web/app.tsx'), false);
});

test('a planned folder glob raises the stage', () => {
  const planned = assessChange({ stage: 'development', risk: 'medium', files: ['server/**'], areas: [AUTH] });
  assert.equal(planned.raised, true);
  assert.equal(planned.effective, 'maintained');
  assert.equal(planned.rules.maxSize, 'S');
  assert.deepEqual(planned.hits[0]?.files, ['server/**']);
  const elsewhere = assessChange({ stage: 'development', risk: 'medium', files: ['web/**'], areas: [AUTH] });
  assert.equal(elsewhere.raised, false);
});
