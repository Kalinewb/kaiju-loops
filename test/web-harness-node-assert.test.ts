// A failed check on a page node says what was wrong. The failing assertions run in a child with little memory and a time
// limit, so that a broken wrap fails this test instead of taking the machine's memory.
import './helpers/web-harness.ts';
import { test } from 'node:test';
import assert, { AssertionError } from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fixture = `
import { createElement, mount, byText } from ${JSON.stringify(new URL('./helpers/web-harness.ts', import.meta.url).href)};
import { test } from 'node:test';
import assert from 'node:assert/strict';

const draw = async (t) => {
  const { box } = await mount(t, () => createElement('div', null,
    createElement('button', null, 'Add a person'), createElement('button', { 'aria-label': 'Close the form' }, 'x')));
  return { button: byText(box, 'button', 'Add a person'), other: byText(box, 'button', 'x') };
};

test('passing', async (t) => {
  const { button, other } = await draw(t);
  assert.equal(button, button);
  assert.strictEqual(button, button);
  assert.deepEqual([button, other], [button, other]);
  assert.deepStrictEqual(button, button);
  assert.notEqual(button, undefined);
  assert.notStrictEqual(button, other);
  assert.notDeepEqual([button], [other]);
  assert.notDeepStrictEqual(button, undefined);
});
test('equal', async (t) => { assert.equal((await draw(t)).button, undefined, 'the form closed'); });
test('deepEqual', async (t) => { const { button, other } = await draw(t); assert.deepEqual([button, other], [], 'no buttons are left'); });
test('notStrictEqual', async (t) => { const { button } = await draw(t); assert.notStrictEqual(button, button, 'a new button was drawn'); });
`;

test('a failed assertion on a page node is short and names the node and the test line', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'node-assert-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'fixture.test.mts');
  writeFileSync(file, fixture);
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: '--max-old-space-size=512' };
  delete env.NODE_TEST_CONTEXT; // Or the child reports to this run instead of printing.
  const child = spawnSync(process.execPath, ['--test', '--test-reporter=spec', file], { env, encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' });
  const output = child.stdout + child.stderr;

  assert.equal(child.signal, null, 'the child was not killed');
  assert.equal(child.status, 1, output.slice(0, 2000));
  assert.ok(output.length < 20_000, `the output is ${output.length} characters`);
  assert.ok(!output.includes('__react'));
  assert.match(output, /pass 1\b/);
  assert.match(output, /fail 3\b/);
  assert.match(output, /the form closed \(equal: actual <button "Add a person">, expected undefined\)/);
  assert.match(output, /no buttons are left \(deepEqual: actual \[<button "Add a person">, <button "Close the form">\], expected \[\]\)/);
  assert.match(output, /a new button was drawn \(notStrictEqual: /);
  // The first line of each stack is the line in the test, not one in the helper.
  const line = fixture.split('\n').findIndex((l) => l.startsWith("test('equal'")) + 1;
  assert.match(output, new RegExp(`fixture\\.test\\.mts:${line}:`));
  assert.ok(!output.includes('node-assert.ts'), output);
});

test('assertions on plain values behave as before', () => {
  assert.equal(1, 1);
  assert.deepEqual({ a: [1] }, { a: [1] });
  assert.notStrictEqual(1, '1');
  assert.throws(() => assert.equal(1, '1', 'not the same'), (e: unknown) => {
    assert.ok(e instanceof AssertionError);
    assert.equal(e.message.split('\n')[0], 'not the same');
    assert.equal(e.actual, 1);
    assert.equal(e.expected, '1');
    assert.equal(e.operator, 'strictEqual');
    assert.match(e.stack!.split('\n    at ')[1], /web-harness-node-assert\.test\.ts/);
    return true;
  });
  assert.throws(() => assert.deepEqual({ a: 1 }, { a: 2 }), { actual: { a: 1 }, expected: { a: 2 }, operator: 'deepStrictEqual' });
  const own = new TypeError('my own error');
  assert.throws(() => assert.equal(1, 2, own), (e) => e === own);
});
