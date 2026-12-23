// A helper for web screen tests, not a test. A failed node:assert comparison prints both sides, and a page node drags
// its page and React's whole tree behind it (over 10 GB, and the file then fails with only 'test failed'). This wraps the
// comparisons on the default export of node:assert/strict: with a page node on either side, pass or fail is decided as
// node:assert decides it, and a failure holds only the message and a short description of each side.
import assert, { AssertionError } from 'node:assert/strict';
import { inspect, isDeepStrictEqual } from 'node:util';
import { FakeNode } from './fake-page.ts';

const holdsNode = (v: unknown): boolean => v instanceof FakeNode || (Array.isArray(v) && v.some(holdsNode));

function describe(v: unknown): string {
  if (v instanceof FakeNode) {
    const label = v.attributes['aria-label'] ?? v.textContent.trim();
    return `<${v.nodeName.toLowerCase()} "${label.slice(0, 80)}">`;
  }
  if (Array.isArray(v)) return `[${v.slice(0, 10).map(describe).join(', ')}${v.length > 10 ? `, and ${v.length - 10} more` : ''}]`;
  return inspect(v, { depth: 0, breakLength: Infinity }).slice(0, 80);
}

const forms = {
  equal: Object.is, strictEqual: Object.is, deepEqual: isDeepStrictEqual, deepStrictEqual: isDeepStrictEqual,
  notEqual: Object.is, notStrictEqual: Object.is, notDeepEqual: isDeepStrictEqual, notDeepStrictEqual: isDeepStrictEqual,
};

const target = assert as unknown as Record<string, (...args: unknown[]) => void>;
for (const [name, same] of Object.entries(forms)) {
  const original = target[name];
  const wanted = !name.startsWith('not');
  const wrapped = (...args: unknown[]) => {
    const [actual, expected, message] = args;
    if (args.length < 2 || !(holdsNode(actual) || holdsNode(expected))) {
      try { return original(...args); } catch (e) {
        // Keeps the test's own line first in the stack, as without the wrap.
        if (e instanceof Error && e !== message) e.stack = e.stack?.replace(/\n +at [^\n]*helpers\/node-assert\.ts[^\n]*/, '');
        throw e;
      }
    }
    if (same(actual, expected) === wanted) return;
    if (message instanceof Error) throw message;
    const sides = { actual: describe(actual), expected: describe(expected) };
    throw new AssertionError({
      ...sides, operator: name, stackStartFn: wrapped,
      message: `${message ?? 'The assertion failed'} (${name}: actual ${sides.actual}, expected ${sides.expected})`,
    });
  };
  target[name] = wrapped;
}
