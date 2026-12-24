// '**/' in an area means "in any folder, or in none", as in git, so the usual areas also cover the top of a project.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_AREAS } from '../server/engine/areas-default.ts';
import { assessChange, sensitiveHits, type Area } from '../shared/risk.ts';

const USUAL: Area[] = DEFAULT_AREAS.map((a) => ({ name: a.name, globs: [...a.globs] }));
const names = (entry: string, areas: Area[] = USUAL) => sensitiveHits([entry], areas).map((h) => h.name);
const covers = (glob: string, entry: string) => names(entry, [{ name: 'x', globs: [glob] }]).length === 1;

test('the usual areas cover files and folders at the top of the project', () => {
  const cases: [string, string][] = [
    ['auth/login.ts', 'login and tokens'],
    ['login.ts', 'login and tokens'],
    ['token.ts', 'login and tokens'],
    ['migrations/001.txt', 'database changes'],
    ['schema.sql', 'database changes'],
    ['deploy.sh', 'deploy scripts'],
  ];
  for (const [path, area] of cases) {
    assert.deepEqual(names(path), [area], path);
    assert.deepEqual(names(`src/${path}`), [area], `src/${path}`);
    assert.deepEqual(names(`./${path}`), [area], `./${path}`);
  }
});

test('a name that only looks alike is left alone', () => {
  for (const path of ['author/a.ts', 'src/oauth/a.ts', 'README.md']) assert.deepEqual(names(path), [], path);
});

test('planned folders and patterns at the top of the project count', () => {
  for (const entry of ['auth', 'auth/']) assert.deepEqual(names(entry), ['login and tokens'], entry);
  // A pattern's '*' can stand for more folders and names, so it may touch further areas too: more care, never less.
  assert.ok(names('auth/*').includes('login and tokens'));
  assert.ok(names('migrations/**').includes('database changes'));
  // Too short to hold '/auth/', so only the reading without a folder in front can answer these.
  assert.equal(covers('**/auth/**', 'auth/?.ts'), true);
  assert.equal(covers('**/auth/**', 'auth-?.ts'), false);
});

test("'/**/' in the middle also stands for a single '/'", () => {
  const glob = 'src/**/auth.ts';
  for (const path of ['src/auth.ts', 'src/a/b/auth.ts']) assert.equal(covers(glob, path), true, path);
  for (const path of ['src/xauth.ts', 'lib/auth.ts']) assert.equal(covers(glob, path), false, path);
  for (const several of ['a/**/b/**/c', 'a/**/**/b/**/c']) assert.equal(covers(several, 'a/b/c'), true, several);
});

test("several '**/' at the start count as one", () => {
  for (const path of ['auth.ts', 'src/auth.ts']) assert.equal(covers('**/**/auth.ts', path), true, path);
});

test('a change at the top of the project gets more care', () => {
  const a = assessChange({ stage: 'development', risk: 'low', files: ['auth/login.ts'], areas: USUAL });
  assert.deepEqual([a.effective, a.raised, a.reason.code], ['maintained', true, 'risk_raised']);
});

test("an entry of very many '**/' is answered quickly", () => {
  const long = 'a/'.repeat(100_000) + 'auth.ts';
  for (const [glob, want] of [['**/'.repeat(100_000) + 'auth.ts', true], ['**/'.repeat(100_000), false], ['a' + '/**'.repeat(100_000) + '/auth.ts', true]] as const) {
    const started = performance.now();
    const found = covers(glob, long);
    const took = performance.now() - started;
    assert.ok(took < 500, `took ${Math.round(took)} ms`);
    if (want) assert.equal(found, true);
  }
});
