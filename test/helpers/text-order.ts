// Order checks on text. Comparing two indexOf() results passes when a text is missing (-1), so check both are there.
import assert from 'node:assert/strict';

/** Fails unless both texts are in `text` and `first` starts before `second`. Looks at the first occurrence of each. */
export function assertBefore(text: string, first: string, second: string, message?: string) {
  const a = text.indexOf(first), b = text.indexOf(second);
  const why = message ? `${message}: ` : '';
  assert.ok(a >= 0, `${why}missing ${JSON.stringify(first)}`);
  assert.ok(b >= 0, `${why}missing ${JSON.stringify(second)}`);
  assert.ok(a < b, `${why}${JSON.stringify(first)} should come before ${JSON.stringify(second)}`);
}
