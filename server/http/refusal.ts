import { words } from '../../shared/words.ts';
import type { WordCode, WordParams } from '../../shared/words.ts';
import { HttpError } from './errors.ts';

/** A refusal with a word code: the plain wording is the message; the code and the technical wording travel with it. */
export function refusal(status: number, code: WordCode, params?: WordParams): HttpError {
  const w = words(code, params);
  return new HttpError(status, w.plain, { code, tech: w.tech });
}
