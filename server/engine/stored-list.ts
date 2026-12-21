// A stored list of paths or globs, read for a decision. The columns only check that the text is JSON, so a value of the
// wrong shape ({}, "x", null, a number) can be stored; it reads as an empty list instead of stopping a claim.

/** The text items of a stored JSON array. Damaged text, a non-list and non-text items give nothing. */
export function storedList(json: string | null | undefined): string[] {
  let parsed: unknown;
  try { parsed = JSON.parse(String(json)); } catch { return []; }
  return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
}
