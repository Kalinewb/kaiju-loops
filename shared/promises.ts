// "Check the promises" (docs/PRODUCT.md "From idea to a working app", step 4): what a list of promises must be before a
// person may see it. Nothing calls this yet: the server's job, the page and Confirm come later. Pure, no I/O. A refusal
// is a short technical reason that never repeats the text.
// The plain-sentence check is the one the plain-words job uses; it is not written a second time here.
import { readPlain } from '../server/engine/plain.ts';

export interface Promises { promises: string[]; not_included: string[] }

export const MIN_PROMISES = 3;
export const MAX_PROMISES = 12;
export const MAX_NOT_INCLUDED = 8;
export const MIN_SENTENCE = 20;
export const MAX_SENTENCE = 160;

export type PromisesCheck = { ok: true } | { ok: false; why: string };

/** A web or mail address, a bare domain such as example.com, an IP address or this computer's own name. */
const ADDRESS = /:\/\/|\bwww\.|\bmailto:|\S@\S|\b[a-z0-9-]{2,}\.[a-z]{2,}\b|\b(?:\d{1,3}\.){3}\d{1,3}\b|\blocalhost\b/i;

/** What is wrong with one sentence, or null. */
function wrong(sentence: unknown): string | null {
  if (typeof sentence !== 'string') return 'not a text';
  if (/[\p{Cc}\u2028\u2029]/u.test(sentence)) return 'not one line';
  if (sentence.length < MIN_SENTENCE || sentence.length > MAX_SENTENCE) return `not ${MIN_SENTENCE} to ${MAX_SENTENCE} characters`;
  if (!/^\p{Lu}/u.test(sentence)) return 'does not begin with a capital letter';
  if (!sentence.endsWith('.')) return 'does not end with a full stop';
  if (/[<>]/.test(sentence)) return 'holds markup';
  if (ADDRESS.test(sentence)) return 'holds an address';
  if (readPlain({ plain: sentence }) === null) return 'not a plain sentence (a model name, command, flag, file name, path or code)';
  return null;
}

/** Whether every line of both lists may be shown. No sentence occurs twice, in one list or across the two. Never throws. */
export function checkPromises(p: Promises): PromisesCheck {
  const no = (why: string): PromisesCheck => ({ ok: false, why });
  const { promises, not_included } = p;
  if (!Array.isArray(promises) || promises.length < MIN_PROMISES || promises.length > MAX_PROMISES) return no(`not ${MIN_PROMISES} to ${MAX_PROMISES} promises`);
  if (!Array.isArray(not_included) || not_included.length > MAX_NOT_INCLUDED) return no(`not 0 to ${MAX_NOT_INCLUDED} "not included" lines`);
  const seen = new Set<string>();
  for (const [name, list] of [['promise', promises], ['not included', not_included]] as const) {
    for (const [i, sentence] of list.entries()) {
      const at = `${name} ${i + 1}`;
      const why = wrong(sentence);
      if (why) return no(`${at}: ${why}`);
      const key = sentence.replace(/\s+/g, ' ').toLowerCase();
      if (seen.has(key)) return no(`${at}: occurs twice`);
      seen.add(key);
    }
  }
  return { ok: true };
}
