// Sensitive areas count whatever the upper and lower case, and a planned folder inside another one counts too
// (shared/risk.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_AREAS } from '../server/engine/areas-default.ts';
import { areaHolds, assessChange, sensitiveHits, type Area } from '../shared/risk.ts';

const USUAL: Area[] = DEFAULT_AREAS.map((a) => ({ name: a.name, globs: [...a.globs] }));
const names = (entry: string, areas: Area[] = USUAL) => sensitiveHits([entry], areas).map((h) => h.name);
const one = (glob: string): Area[] => [{ name: 'x', globs: [glob] }];
const hits = (glob: string, entry: string) => names(entry, one(glob)).length === 1;

test('files written with capitals hit the usual areas, as in lower case', () => {
  const cases: [string, string][] = [
    ['src/pages/Login.tsx', 'login and tokens'],
    ['src/Auth/session.ts', 'login and tokens'],
    ['app/Token.cs', 'login and tokens'],
    ['db/Migrations/001.cs', 'database changes'],
    ['Schema.SQL', 'database changes'],
  ];
  for (const [file, area] of cases) {
    assert.deepEqual(names(file), [area], file);
    assert.deepEqual(names(file.toLowerCase()), [area], file.toLowerCase());
  }
});

test('an area typed with capitals covers files written without them', () => {
  assert.ok(hits('Server/Auth*', 'server/auth.ts'));
  assert.ok(hits('Server/DB', 'server/db/a.ts'), 'a typed folder');
  assert.ok(hits('Server/Auth/**', 'server/auth'), 'a planned folder');
  assert.ok(hits('Server/Auth*', 'SERVER/*'), 'a planned pattern');
});

test('what was a hit stays one for letters whose lower case is unusual', () => {
  assert.ok(hits('İ?', 'İa'));
  assert.ok(hits('?.ts', 'İ.ts'));
  assert.ok(hits('ΟΔΟΣ*', 'ΟΔΟΣA'));
  assert.ok(areaHolds(['ΟΔΟΣ'], 'ΟΔΟΣ/a'));
});

test('planned patterns and planned folders count, also inside another folder', () => {
  for (const entry of ['src/Auth/*', 'src/auth', 'src/auth/', './src/Auth', 'db/migrations', 'packages/app/src/auth', 'auth']) {
    assert.ok(names(entry).length > 0, entry);
  }
  assert.ok(hits('**/auth/*', 'src/auth'));
});

test('a name that only looks alike, a folder higher up and other endings are no hit', () => {
  for (const entry of ['src/oauth', 'src/author', 'src', 'README.md']) assert.deepEqual(names(entry), [], entry);
  assert.ok(!hits('server/auth?', 'server/auth'));
  assert.ok(!hits('*.service', 'README.md'));
});

test('the hit and the technical reason show the file and the entry as they were given', () => {
  const areas: Area[] = [{ name: 'Sign-in', globs: ['Server/Auth*'] }];
  const files = ['server/AUTH.ts'];
  assert.deepEqual(sensitiveHits(files, areas), [{ name: 'Sign-in', globs: ['Server/Auth*'], files }]);
  const { reason } = assessChange({ stage: 'development', risk: 'high', files, areas });
  assert.ok(reason.tech.includes('Server/Auth*') && reason.tech.includes('server/AUTH.ts'), reason.tech);
});

test('a capitalised sign-in file and a planned folder raise the stage', () => {
  for (const file of ['src/pages/Login.tsx', 'src/auth']) {
    const got = assessChange({ stage: 'development', risk: 'high', files: [file], areas: USUAL });
    assert.equal(got.effective, 'maintained', file);
    assert.ok(got.raised, file);
  }
});

test('an area holds a found path whatever the case', () => {
  assert.ok(areaHolds(['Server/DB'], 'server/db/a.ts'));
  assert.ok(areaHolds(['server/db/**'], 'Server/DB'));
});

test('a path of a million characters with capitals is answered quickly', () => {
  const path = `${'Ab/'.repeat(333_333)}Login.TS`;
  const started = performance.now();
  sensitiveHits([path], USUAL);
  assert.ok(performance.now() - started < 500);
});
