// A test switched off by options that open after its body, or that sit inside a choice.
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
const AFTER_BODY = (name: string) => [
  `}, { ${name}: true,`,
  `  }, { timeout: 5, ${name}: true,`,
  `}, { ${name}: true, timeout: 5,`,
  `}, { timeout: 5, ${name}: true, retry: 2,`,
  `}, { timeout: 5, ${name},`,
  `}, { timeout: 5, ${name}`,
  `}, { '${name}': 'later',`,
  `}, { env: { A: 1 }, ${name}: true,`,
  `}, { ${name}: true, env: {`,
  // The object closes, and the call closes on a later line.
  `}, { ${name}: true }`,
  `}, { ${name}: true },`,
  `}, process.env.CI ? { ${name}: true } : {});`,
  `}, process.env.CI ? {} : { ${name}: true });`,
  `}, (process.env.CI ? ({ ${name}: true }) : {}));`,
];
const IN_CHOICE = (name: string) => [
  `test('a', cond ? ({ ${name}: true }) : {}, fn);`,
  `test('a', cond ? {} : ({ ${name}: true }), fn);`,
  `test('a', cond ? ({ ${name}: true }) : ({}), fn);`,
  `test('a', cond ? ({}) : { ${name}: true }, fn);`,
  `test('a', cond ? (({ ${name}: true })) : {}, fn);`,
  `test('a', cond ? slow && ({ ${name}: true }) : {}, fn);`,
  `test('a', a ? {} : b ? ({ ${name}: true }) : {}, fn);`,
  `test('a', env?.CI ?? local ? ({ timeout: 5, ${name} }) : {}, fn);`,
  `it.each(rows)('a', cond ? ({ ${name}: true }) : {}, fn);`,
];

test('options that open after a test body and go on are refused in a changed file', () => {
  for (const name of NAMES) for (const line of AFTER_BODY(name)) refused('M', line);
});

test('options inside a choice are refused in a changed file, in either branch', () => {
  for (const name of NAMES) for (const line of IN_CHOICE(name)) refused('M', line);
});

test('in a new file both forms are refused with only, and pass with skip and todo', () => {
  for (const line of [...AFTER_BODY('only'), ...IN_CHOICE('only')]) refused('A', line);
  for (const name of ['skip', 'todo']) for (const line of [...AFTER_BODY(name), ...IN_CHOICE(name)]) passes('A', line);
});

test('look-alike lines that switch nothing off still pass', () => {
  for (const line of [
    '}, { timeout: 5,',
    '}, {',
    '}, { skip: false,',
    '}, { page: { offset: 1, skip: 10 },',
    '}, { skip: 10 }];',
    '}, { skip: 10 }, 5];',
    '}, { skip }: Options) {',
    '}, rows.map((r) => ({ skip: r })));',
    '}, [{ skip: 10 }]);',
    'const f = (a: number, o = { skip: true }) => {',
    'function page(a: number, o: { skip: boolean } = { skip: true }) {',
    "test('a', (a: number, o = { skip: true }) => {",
    "test('a', (o = { skip: true }): void => {});",
    "test('a', cond ? first : ({ skip }): void => {});",
    "test('a', env?.fn ?? (({ skip }): void => {}));",
    "test('a', cond ? ({ timeout: 5 }) : {}, fn);",
    "test('a', cond ? ({ skip: false }) : {}, fn);",
    "test('a', () => page(cond ? ({ skip: 1 }) : {}));",
    "// }, { skip: true,",
    "const s = '}, { only: true,';",
  ]) passes('M', line);
});
