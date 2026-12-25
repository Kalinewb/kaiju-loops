// A test switched off by options with a comma or a type after them, spread into the options, or in a choice split over lines.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkGuard } from '../shared/guard.ts';

const rules = (status: 'A' | 'M', line: string) => checkGuard({
  changes: [{ status, path: 'test/a.test.ts', addedLines: [line], removedLines: [] }], uncommitted: false, task: {},
  config: { protectedGlobs: [], ownerOnlyGlobs: [], testGlobs: ['test/*'] },
}).map((b) => b.rule);
const refused = (status: 'A' | 'M', line: string) => assert.deepEqual(rules(status, line), ['test_switched_off'], line);
const passes = (status: 'A' | 'M', line: string) => assert.deepEqual(rules(status, line), [], line);

const NAMES = ['skip', 'todo', 'only'];
/** A comma and a bracket, or the name of a type, after the options that follow a test's body. */
const AFTER_OPTIONS = (name: string) => [
  `}, { ${name}: true }, );`,
  `}, { ${name}: true },)`,
  `  }, { timeout: 5, ${name} }, );`,
  `}, { ${name}: true } as TestOptions);`,
  `}, { ${name}: true } satisfies TestOptions);`,
  `}, { ${name}: true } as Parameters<typeof test>[1]);`,
  `}, { ${name}: true } satisfies Record<string, boolean>);`,
  `}, { ${name}: true } as unknown as TestOptions, );`,
  `}, { ${name}: true } as TestOptions`,
  `}, { ${name}: true } as TestOptions,`,
];
/** An object spread straight into the options. */
const SPREAD = (name: string) => [
  `test('a', { ...{ ${name}: true } }, () => {`,
  `test('a', { ...(cond ? { ${name}: true } : {}) }, fn);`,
  `test('a', { ...(cond ? {} : { ${name}: true }) }, fn);`,
  `test('a', { ...(cond ? ({ ${name}: true }) : {}) }, fn);`,
  `test('a', { ...cond ? { ${name}: true } : {} }, fn);`,
  `test('a', { ...(cond && { ${name}: true }) }, fn);`,
  `test('a', { ...cond && { ${name} } }, fn);`,
  `test('a', { ...(({ ${name}: true })), timeout: 5 }, fn);`,
  `test('a', { timeout: 5, ...{ retry: 1, ${name}: true } }, fn);`,
  `test('a', { ...opts, ...{ ${name}: true } }, fn);`,
  `test('a', { ...{ ...{ ${name}: true } } }, fn);`,
  `test('a', { ...{}, ${name}: true }, fn);`,
  `}, { ...{ ${name}: true } });`,
  `  { ...(cond ? { ${name}: true } : {}) },`,
  `  timeout: 5, ...{ ${name}: true },`,
];
/** A line that begins with a branch of a choice. */
const BRANCH = (name: string) => [
  `  ? { ${name}: true }`,
  `  : { ${name}: true },`,
  `  : { ${name}: true }, () => {`,
  `  ? { ${name}: 'later' }`,
  `  : { ${name}: reason },`,
  `  ? { ${name}: 10 > rows }`,
  `  ? { ${name} }`,
  `  : { timeout: 5, ${name}: true,`,
  `  ? ({ ${name}: true })`,
  `  : (({ ${name}: true })),`,
  `  ? ({ ${name}: true }) : {},`,
  `  ? { timeout: 5 } : { ${name}: true },`,
  `  : { ...{ ${name}: true } },`,
];
const ALL = (name: string) => [...AFTER_OPTIONS(name), ...SPREAD(name), ...BRANCH(name)];

test('a comma or a type after the options does not hide them', () => {
  for (const name of NAMES) for (const line of AFTER_OPTIONS(name)) refused('M', line);
});

test('options that are spread in are refused', () => {
  for (const name of NAMES) for (const line of SPREAD(name)) refused('M', line);
});

test('a choice split over lines is refused in either branch', () => {
  for (const name of NAMES) for (const line of BRANCH(name)) refused('M', line);
});

test('in a new file every form is refused with only, and passes with skip and todo', () => {
  for (const line of ALL('only')) refused('A', line);
  for (const name of ['skip', 'todo']) for (const line of ALL(name)) passes('A', line);
});

test('look-alike lines that switch nothing off still pass', () => {
  for (const name of NAMES) for (const line of [
    `}, { ${name}: 10 }, 5];`,
    `}, { ${name}: 10 }, ];`,
    `}, { ${name}: 10 } as Page, 5];`,
    `}, { ${name}: 10 } as Page];`,
    `}, { ${name}: false } as TestOptions);`,
    `}, { ${name}: false }, );`,
    `test('a', { ...row({ ${name}: 5 }) }, fn);`,
    `test('a', { ...rows?.at({ ${name}: 5 }) }, fn);`,
    `test('a', { ...make?.({ ${name}: 5 }) }, fn);`,
    `test('a', { ...(cond ? row({ ${name}: 5 }) : {}) }, fn);`,
    `test('a', { ...[{ ${name}: 5 }] }, fn);`,
    `test('a', { page: { ...{ ${name}: 5 } } }, fn);`,
    `test('a', { ...opts, page: { ${name}: 5 } }, fn);`,
    `test('a', { ...opts }, fn);`,
    `test('a', { ...{ ${name}: false } }, fn);`,
    `  ? { ${name}: 10 }`,
    `  ? { ${name}: -1 },`,
    `  ? { ${name}: 1_000, limit: 5 }`,
    `  : { limit: 5, ${name}: 10 };`,
    `  ? { ${name}: false }`,
    `  ? { page: { ${name}: true } }`,
    `  ? page({ ${name}: true })`,
    `  : ({ ${name} }): void => {},`,
    `  ?? { ${name}: 10 }`,
  ]) passes('M', line);
});

test('the refused forms inside a comment or a string switch nothing off', () => {
  for (const name of NAMES) for (const line of ALL(name)) {
    for (const hidden of [`// ${line}`, `/* ${line} */`, `const s = ${JSON.stringify(line)};`]) passes('M', hidden);
  }
});
