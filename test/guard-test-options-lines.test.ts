// A test switched off on a line that begins with a spread or '&&', or under a name written in square brackets.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkGuard } from '../shared/guard.ts';

const rules = (status: 'A' | 'M', line: string, path = 'test/a.test.ts') => checkGuard({
  changes: [{ status, path, addedLines: [line], removedLines: [] }], uncommitted: false, task: {},
  config: { protectedGlobs: [], ownerOnlyGlobs: [], testGlobs: ['test/*'] },
}).map((b) => b.rule);
const refused = (status: 'A' | 'M', line: string) => assert.deepEqual(rules(status, line), ['test_switched_off'], line);
const passes = (status: 'A' | 'M', line: string) => assert.deepEqual(rules(status, line), [], line);

const NAMES = ['skip', 'todo', 'only'];
/** A line that begins with a spread, inside options over several lines. */
const SPREAD = (name: string) => [
  `  ...{ ${name}: true },`,
  `  ...(process.env.CI ? { ${name}: true } : {}),`,
  `  ...(process.env.CI ? {} : { ${name}: true }),`,
  `  ...cond ? { ${name}: true } : {},`,
  `  ...(cond && { ${name} }),`,
  `  ...cond && { ${name}: true },`,
  `  ...opts, ${name}: true,`,
  `  ...opts, timeout: 5, ${name},`,
  `  ...opts, ...{ ${name}: true },`,
  `  ...{ retry: 1, ${name}: 'later' } });`,
  `...{ ${name}: true }`,
];
/** A line that begins with '&&' and an object. */
const AND = (name: string) => [
  `  && { ${name}: true }),`,
  `  && { ${name} },`,
  `  && ({ ${name}: true })),`,
  `  && (({ timeout: 5, ${name}: reason })),`,
  `&& { ${name}: true,`,
];
/** A name written as a computed key. */
const COMPUTED = (name: string) => [`'${name}'`, `"${name}"`, `\`${name}\``].flatMap((key) => [
  `test('a', { [${key}]: true }, fn);`,
  `test('a', { timeout: 5, [ ${key} ] : true }, fn);`,
  `}, { [${key}]: true });`,
  `}, { [${key}]: true,`,
  `  { [${key}]: true },`,
  `  [${key}]: true,`,
  `  [${key}]: true, timeout: 5,`,
  `  timeout: 5, [${key}]: true,`,
  `  ['retry']: 1, [${key}]: true,`,
  `  ...{ [${key}]: true },`,
  `  ...opts, [${key}]: true,`,
  `  && { [${key}]: true }),`,
  `  ? { [${key}]: true }`,
]);
const ALL = (name: string) => [...SPREAD(name), ...AND(name), ...COMPUTED(name)];

test('a line that begins with a spread is refused', () => {
  for (const name of NAMES) for (const line of SPREAD(name)) refused('M', line);
});

test('a line that begins with && and an object is refused', () => {
  for (const name of NAMES) for (const line of AND(name)) refused('M', line);
});

test('a name in square brackets is refused like a plain name', () => {
  for (const name of NAMES) for (const line of COMPUTED(name)) refused('M', line);
});

test('in a new file every form is refused with only, and passes with skip and todo', () => {
  for (const line of ALL('only')) refused('A', line);
  for (const name of ['skip', 'todo']) for (const line of ALL(name)) passes('A', line);
});

test('look-alike lines that switch nothing off still pass', () => {
  for (const name of NAMES) for (const line of [
    `  ...row({ ${name}: 5 }),`,
    `  ...rows.map((r) => ({ ${name}: true, ...r })),`,
    `  ...(more ? [{ ${name}: 5 }] : []),`,
    `  ...{ ${name}: 10, limit: 5 },`,
    `  ...{ ${name}: false },`,
    `  ...opts,`,
    `  ...opts, ${name}: 5,`,
    `  ...{ page: { ${name}: true } },`,
    `  ...rows: { ${name}: boolean }[]`,
    `  && page({ ${name}: true })`,
    `  && { ${name}: 10 }`,
    `  && { [\`${name}\`]: -1 },`,
    `  && { ${name}: false }`,
    `  && { page: { ${name}: true } }`,
    `  ['${name}', 5],`,
    `rows['${name}'] = 5;`,
    `const x = rows['${name}'];`,
    `const x = flag ? rows['${name}'] : null;`,
    `  [${name}]: true,`,
    `test('a', { [${name}]: true }, fn);`,
    `test('a', { ['${name}']: false }, fn);`,
    `test('a', { ['no${name}']: true }, fn);`,
    `test('a', () => page({ ['${name}']: 1 }));`,
  ]) passes('M', line);
});

test('a name in square brackets is read only in JavaScript and TypeScript', () => {
  for (const name of NAMES) for (const line of [
    `value = flag ? opts['${name}'] : nil`,
    `value = flag ? opts["${name}"] : nil`,
    `value = flag ? opts[ '${name}' ]: nil`,
  ]) for (const path of ['test/a_spec.rb', 'test/test_a.py']) assert.deepEqual(rules('M', line, path), [], `${path}: ${line}`);
});

test('the refused forms inside a comment or a string switch nothing off', () => {
  for (const name of NAMES) for (const line of ALL(name)) {
    for (const hidden of [`// ${line}`, `/* ${line} */`, `const s = ${JSON.stringify(line)};`]) passes('M', hidden);
  }
});

test('a very long line that begins with a spread is judged quickly', () => {
  const long = (part: string) => `...${part.repeat(Math.ceil(100_000 / part.length))}`;
  for (const line of [
    long('('),
    long('(f() || '),
    long('{ ...'),
    long('{ a: 1 }, '),
    long(' '),
    `...rows${long(' ').slice(3)}`,
    `&& ${long('(').slice(3)}{ a: 1 }`,
    `...(${long('x() && ').slice(3)}{ skip: true })`,
  ]) {
    const start = performance.now();
    rules('M', line);
    const took = performance.now() - start;
    assert.ok(took < 500, `${line.slice(0, 20)}: ${Math.round(took)} ms`);
  }
  refused('M', `...(${long('x() && ').slice(3)}{ skip: true })`);
});
