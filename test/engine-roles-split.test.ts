import test from 'node:test';
import assert from 'node:assert/strict';
import { SPLIT_SCHEMA, readSplit } from '../server/engine/roles/split.ts';
import { isWordCode, words } from '../shared/words.ts';

const child = (over: Record<string, unknown> = {}) => ({
  title: 'Add the battery reading', body: 'Read the level.', checks: [{ cmd: 'node --test test/a.test.ts', expect: 'exit0' }], files: ['server/a/*'], ...over,
});
const answer = (children: unknown, over: Record<string, unknown> = {}) => ({ can_split: true, reason: 'Two areas.', children, ...over });
const two = () => [child(), child({ title: 'Show it', files: ['web/*'] })];
const refused = (raw: unknown) => { const r = readSplit(raw); assert.equal(r.ok, false); return (r as { why: string }).why; };

test('the schema is strict and asks for every field', () => {
  assert.equal(SPLIT_SCHEMA.additionalProperties, false);
  assert.deepEqual(SPLIT_SCHEMA.required, ['can_split', 'reason', 'children']);
  const item = (SPLIT_SCHEMA.properties.children as { items: { additionalProperties: boolean; required: string[] } }).items;
  assert.equal(item.additionalProperties, false);
  assert.deepEqual(item.required, ['title', 'body', 'checks', 'files']);
});

test('a valid two-child answer is returned, trimmed', () => {
  const r = readSplit(answer([child({ title: '  Add it  ' }), child({ files: [' web/* '] })]));
  assert.ok(r.ok);
  assert.equal(r.children.length, 2);
  assert.equal(r.children[0].title, 'Add it');
  assert.deepEqual(r.children[1].files, ['web/*']);
});

test('can_split false is refused with a reason', () => {
  assert.match(refused(answer([], { can_split: false })), /cannot be split/);
});

test('one child and six children are refused', () => {
  refused(answer([child()]));
  const six = Array.from({ length: 6 }, (_, i) => child({ files: [`d${i}/*`] }));
  refused(answer(six));
  assert.ok(readSplit(answer(six.slice(0, 5))).ok);
});

test('a child with no checks is refused, naming the part', () => {
  assert.match(refused(answer([child(), child({ checks: [], files: ['web/*'] })])), /part 2/);
});

test('a child with an invalid expect is refused, naming the part', () => {
  assert.match(refused(answer([child({ checks: [{ cmd: 'x', expect: 'passes' }] }), child({ files: ['web/*'] })])), /part 1/);
  assert.match(refused(answer([child(), child({ files: ['web/*'], checks: [{ cmd: 'x', expect: 'contains:' }] })])), /part 2/);
});

test('a child with no files is refused, naming the part', () => {
  assert.match(refused(answer([child(), child({ files: [] })])), /part 2/);
  assert.match(refused(answer([child({ files: ['  '] }), child({ files: ['web/*'] })])), /part 1/);
});

test('a child with an empty title is refused, naming the part', () => {
  assert.match(refused(answer([child({ title: '  ' }), child({ files: ['web/*'] })])), /part 1/);
  assert.match(refused(answer([child(), child({ files: ['web/*'], title: 'x'.repeat(121) })])), /part 2/);
  assert.match(refused(answer([child(), child({ files: ['web/*'], body: '' })])), /part 2/);
});

test('children whose globs overlap are refused; disjoint ones are accepted', () => {
  const why = refused(answer([child({ files: ['server/*'] }), child({ files: ['server/db.ts'] })]));
  assert.match(why, /1/);
  assert.match(why, /2/);
  assert.ok(readSplit(answer([child({ files: ['server/a/*'] }), child({ files: ['web/*'] })])).ok);
});

test('whole-repository globs and parent paths are refused', () => {
  for (const f of ['*', '**', '**/*', '.', './', '/etc/passwd', '../x', 'web/../server/db.ts']) {
    assert.match(refused(answer([child(), child({ files: [f] })])), /part 2/, f);
  }
});

test('extra properties are ignored and bad input never throws', () => {
  const r = readSplit(answer([{ ...child(), extra: 1, checks: [{ cmd: 'a', expect: 'exit0', more: 2 }] }, child({ files: ['web/*'] })], { other: true }));
  assert.ok(r.ok);
  assert.deepEqual(Object.keys(r.children[0]).sort(), ['body', 'checks', 'files', 'title']);
  assert.deepEqual(r.children[0].checks, [{ cmd: 'a', expect: 'exit0' }]);
  for (const bad of [null, undefined, 'x', 7, [], {}, answer('no'), answer([null, 3]), answer([child({ checks: 'x' }), child({ files: ['web/*'] })]), answer([child({ files: [5] }), child({ files: ['web/*'] })])]) {
    assert.equal(readSplit(bad).ok, false);
  }
});

test('the refusal does not repeat the model text', () => {
  const why = refused(answer([child({ title: 'SECRET-TITLE', checks: [{ cmd: 'SECRET-CMD', expect: 'SECRET-EXPECT' }] }), child({ files: ['web/*'] })]));
  assert.doesNotMatch(why, /SECRET/);
  assert.doesNotMatch(refused(answer([child(), child({ files: ['../SECRET-PATH'] })])), /SECRET/);
});

test('the returned children share no objects with the input', () => {
  const input = answer(two());
  const r = readSplit(input);
  assert.ok(r.ok);
  const kids = input.children as ReturnType<typeof child>[];
  r.children.forEach((c, i) => {
    assert.notEqual(c, kids[i]);
    assert.notEqual(c.checks, kids[i].checks);
    assert.notEqual(c.checks[0], kids[i].checks[0]);
    assert.notEqual(c.files, kids[i].files);
  });
  r.children[0].files.push('changed');
  assert.deepEqual(kids[0].files, ['server/a/*']);
});

test('each refusal has its own code, with the parameters the words need, and `why` is the plain wording of that code', () => {
  const code = (raw: unknown) => {
    const r = readSplit(raw);
    assert.equal(r.ok, false);
    const { code, params, why } = r as { code: string; params: Record<string, string | number>; why: string };
    assert.ok(isWordCode(code), code);
    assert.equal(why, words(code, params).plain, `${code}: why is the plain wording`);
    assert.match(why, /^[A-Z].*\.$/, `${code}: one sentence`);
    return { code, params };
  };
  assert.equal(code(null).code, 'split_unreadable');
  assert.equal(code({ can_split: 'yes' }).code, 'split_unreadable');
  assert.equal(code(answer([], { can_split: false })).code, 'split_declined');
  assert.equal(code(answer([child()])).code, 'split_count');
  assert.deepEqual(code(answer(Array.from({ length: 6 }, (_, i) => child({ files: [`d${i}/*`] })))).params, { n: 6, min: 2, max: 5 });
  assert.match(words('split_count', { n: 6, min: 2, max: 5 }).plain, /at most 5/);
  assert.match(words('split_count', { n: 1, min: 2, max: 5 }).plain, /at least 2/);
  for (const bad of [{ title: ' ' }, { title: 'x'.repeat(121) }, { body: '' }]) {
    const r = code(answer([child(), child({ files: ['web/*'], ...bad })]));
    assert.equal(r.code, 'split_part_title'); assert.equal(r.params.part, 2);
  }
  assert.equal(code(answer([child({ title: 'x' }), 'text'])).code, 'split_part_title');
  assert.deepEqual(code(answer([child(), child({ checks: [], files: ['web/*'] })])), { code: 'split_part_checks', params: { part: 2, problem: 'none' } });
  assert.equal(code(answer([child({ checks: [{ cmd: 'x', expect: 'passes' }] }), child({ files: ['web/*'] })])).code, 'split_part_checks');
  assert.deepEqual(code(answer([child(), child({ files: [] })])), { code: 'split_part_files', params: { part: 2, problem: 'none' } });
  assert.equal(code(answer([child({ files: ['../x'] }), child({ files: ['web/*'] })])).code, 'split_part_files');
  assert.deepEqual(code(answer([child({ files: ['server/*'] }), child({ files: ['server/db.ts'] })])), { code: 'split_overlap', params: { a: 1, b: 2 } });
  // The plain words name the part, and never repeat what the model wrote.
  const r = readSplit(answer([child(), child({ title: 'SECRET-TITLE', files: [] })]));
  assert.ok(!r.ok && /part 2/.test(r.why) && !r.why.includes('SECRET'));
});
