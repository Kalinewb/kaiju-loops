import type { CheckSpec } from '../../shared/runner-api.ts';
// A stored list of paths or globs, read for a decision. The columns only check that the text is JSON, so a value of the
// wrong shape ({}, "x", null, a number) can be stored; it reads as an empty list instead of stopping a claim.

/** The text items of a stored JSON array. Damaged text, a non-list and non-text items give nothing. */
export function storedList(json: string | null | undefined): string[] {
  let parsed: unknown;
  try { parsed = JSON.parse(String(json)); } catch { return []; }
  return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
}

/**
 * The checks of a stored JSON array: the entries that are objects with a text `cmd` and a text `expect`. Damaged text, a
 * non-list and malformed entries give nothing.
 *
 * Decision: a task whose checks list is damaged is built with no checks (the runner already answers "no tests" for an
 * empty list) and is never given a pass it did not earn.
 */
export function storedChecks(json: string | null | undefined): CheckSpec[] {
  let parsed: unknown;
  try { parsed = JSON.parse(String(json)); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((c): c is CheckSpec => !!c && typeof c === 'object' && typeof (c as CheckSpec).cmd === 'string' && typeof (c as CheckSpec).expect === 'string');
}
