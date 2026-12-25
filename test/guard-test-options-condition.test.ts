// A test switched off on a line that begins with '||', '??' or a condition, or by options put together by Object.assign.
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
/** The ways one option is written in an object. */
const OPTIONS = (name: string) => [`${name}: true`, `'${name}': true`, `"${name}": true`, `['${name}']: true`, name];
/** A line that begins with '||' or '??' and an object. */
const OR = (option: string) => ['||', '??'].flatMap((sign) => [
  `  ${sign} { ${option} }),`,
  `  ${sign} { ${option} },`,
  `  ${sign} ({ ${option} })),`,
  `${sign} (({ timeout: 5, ${option} })),`,
  `  ${sign} { ${option},`,
]);
const CONDITIONS = [
  'process.env.CI', "process.platform === 'win32'", 'isWindows', '!isWindows', 'opts', 'env?.CI', '!!process.env.CI', 'rows.length > 2',
  'mode != null', 'a.b !== c.d', "os === \"win32\"", 'level <= -1',
];
/** A line of a test call's arguments that begins with the condition itself. */
const CONDITION = (option: string) => CONDITIONS.flatMap((cond) => [
  `  ${cond} ? { ${option} } : {},`,
  `  ${cond} ? ({ ${option} }) : {},`,
  `  ${cond} ? {} : { ${option} },`,
  `  ${cond} ? {} : ({ ${option} }),`,
  `  ${cond} ? undefined : { ${option} });`,
  `  ${cond} && { ${option} },`,
  `  ${cond} && { ${option} }),`,
  `  ${cond} && ({ ${option} }),`,
  `  ${cond} || { ${option} },`,
  `  ${cond} ?? { ${option} },`,
  `${cond} && other && { ${option} },`,
]);
/** Options put together where an argument of a test call can begin. */
const ASSIGN = (option: string) => [
  `test('a', Object.assign({}, { ${option} }), fn)`,
  `test('a', Object.assign({}, ({ ${option} })), fn);`,
  `test('a', Object.assign({ ${option} }, base), fn);`,
  `test('a', Object.assign(Object.assign({}, base), { ${option} }), fn);`,
  `test('a', cond ? Object.assign({}, { ${option} }) : {}, fn);`,
  `test('a', cond ? {} : Object.assign({}, { ${option} }), fn);`,
  `test('a', { ...Object.assign({}, { ${option} }) }, fn);`,
  `test('a', { ...(cond ? Object.assign({}, { ${option} }) : {}) }, fn);`,
  `}, Object.assign({}, { ${option} }));`,
  `}, Object.assign({}, ({ ${option} })));`,
  `}, (Object.assign({}, { ${option} })));`,
  `}, Object.assign({}, { ${option},`,
  `  ...Object.assign({}, { ${option} }),`,
  `  && Object.assign({}, { ${option} }),`,
  `  cond && Object.assign({}, { ${option} }),`,
];
const ALL = (name: string) => OPTIONS(name).flatMap((option) => [...OR(option), ...CONDITION(option), ...ASSIGN(option)]);

test("a line that begins with '||' or '??' and an object is refused", () => {
  for (const name of NAMES) for (const option of OPTIONS(name)) for (const line of OR(option)) refused('M', line);
});

test('a line that begins with a condition is refused', () => {
  for (const name of NAMES) for (const option of OPTIONS(name)) for (const line of CONDITION(option)) refused('M', line);
});

test('options put together by Object.assign are refused', () => {
  for (const name of NAMES) for (const option of OPTIONS(name)) for (const line of ASSIGN(option)) refused('M', line);
});

test('in a new file every form is refused with only, and passes with skip and todo', () => {
  for (const line of ALL('only')) refused('A', line);
  for (const name of ['skip', 'todo']) for (const line of ALL(name)) passes('A', line);
});

test('look-alike lines that switch nothing off still pass', () => {
  for (const name of NAMES) for (const line of [
    `  || { ${name}: 10, take: 5 },`,
    `  ?? { ${name}: 10 }`,
    `  || { ${name}: false },`,
    `  || { page: { ${name}: true } },`,
    `  || page({ ${name}: true }),`,
    `  page ? { ${name}: 5 } : {},`,
    `  cond && page({ ${name}: true }),`,
    `  options?: { ${name}: boolean };`,
    `  ${name}?: boolean;`,
    `  return cond && { ${name}: true };`,
    `  const o = cond ? { ${name}: true } : {};`,
    `  rows = cond ? { ${name}: true } : {};`,
    `const o = Object.assign({}, { ${name}: true });`,
    `test('a', () => Object.assign({}, { ${name}: true }));`,
    `test('a', page({ ${name}: 5 }), fn);`,
    // Keywords, and whatever sets something.
    `  return !cond && { ${name}: true };`,
    `  let o = opts || { ${name}: true };`,
    `  var o = opts ?? { ${name}: true };`,
    `  export const o = cond && { ${name}: true };`,
    `  yield cond ? { ${name}: true } : {};`,
    `  throw cond ? first : { ${name}: true };`,
    `  case cond ? { ${name}: true } : 0:`,
    `  rows ||= { ${name}: true };`,
    `  rows ??= { ${name}: true };`,
    `  rows.page &&= { ${name}: true };`,
    // Brackets that are not those of Object.assign, or that no argument begins with.
    `test('a', () => (Object.assign({}, { ${name}: true })));`,
    `}, () => Object.assign({}, { ${name}: true }));`,
    `test('a', myObject.assign({}, { ${name}: true }), fn);`,
    `test('a', page(Object.assign({}, { ${name}: true })), fn);`,
    `test('a', { page: Object.assign({}, { ${name}: true }) }, fn);`,
    `  Object.assign(page, { ${name}: true });`,
  ]) passes('M', line);
});

test('the refused forms inside a comment or a string switch nothing off', () => {
  for (const name of NAMES) for (const line of ALL(name)) {
    for (const hidden of [`// ${line}`, `/* ${line} */`, `const s = ${JSON.stringify(line)};`]) passes('M', hidden);
  }
});

test("lines that begin with '||', '??' or a condition are read only in JavaScript and TypeScript", () => {
  for (const name of NAMES) {
    const option = `${name}: true`;
    for (const line of [...OR(option), ...CONDITION(option)]) {
      for (const path of ['test/a_spec.rb', 'test/test_a.py']) assert.deepEqual(rules('M', line, path), [], `${path}: ${line}`);
    }
  }
});

test('very long lines are judged quickly', () => {
  const long = (part: string) => part.repeat(Math.ceil(100_000 / part.length));
  const parts = ['x || ', '|| (', 'a.', 'Object.assign(', 'a?.', '!', 'a === ', ' '];
  for (const part of parts) for (const line of [
    long(part),
    `x${long(part)}{ skip: 5 }`,
    `x || ${long(part)}`,
    `|| ${long(part)}{ skip: 5 }`,
    `test('a', ${long(part)}`,
    `}, ${long(part)}`,
    `...${long(part)}`,
  ]) {
    const start = performance.now();
    rules('M', line);
    const took = performance.now() - start;
    assert.ok(took < 500, `${line.slice(0, 20)} (${part}): ${Math.round(took)} ms`);
  }
  refused('M', `x || ${long('x || ')}{ skip: true }`);
  refused('M', `test('a', ${long('Object.assign(')}{ skip: true }`);
});
