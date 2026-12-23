// "Check the promises" (docs/PRODUCT.md "From idea to a working app", step 4), the machine's half: what a model is asked,
// the form it answers in, and how the answer is read. Nothing calls this yet: the server's job, the page and Confirm come
// later. The answer is model output and never trusted: only the schema's keys are read, every sentence is checked
// (shared/promises.ts), and a refusal never repeats anything the model wrote. No database, job or route here.
import { MAX_ADDED_TEXT } from '../../../shared/locked-mock.ts';
import { MAX_NOT_INCLUDED, MAX_PROMISES, MAX_SENTENCE, MIN_PROMISES, MIN_SENTENCE, checkPromises } from '../../../shared/promises.ts';
import type { Promises } from '../../../shared/promises.ts';
import type { Answered } from '../../../shared/start-talk.ts';
import { words } from '../../../shared/words.ts';
import { first } from '../cut.ts';
import {
  DATA_WARNING, MAX_ANSWER, MAX_IDEA, MAX_NAME, MAX_QUESTION, MAX_QUESTIONS, MAX_ROUNDS, MAX_TEXT, answeredData, asData, hasExactly, isObj, object,
} from './start.ts';

/** The most characters a prompt may have. */
export const PROMISES_PROMPT_MAX = 24_000;

// The most kept screens and parts a prompt names; the caller puts the screens first.
const MAX_KEPT = 100;

export const PROMISES_SCHEMA = object({
  promises: object({
    promises: {
      type: 'array', minItems: MIN_PROMISES, maxItems: MAX_PROMISES, items: { type: 'string' },
      description: `${MIN_PROMISES} to ${MAX_PROMISES} sentences the app must keep, each on one line of ${MIN_SENTENCE} to ${MAX_SENTENCE} characters.`,
    },
    not_included: {
      type: 'array', maxItems: MAX_NOT_INCLUDED, items: { type: 'string' },
      description: `0 to ${MAX_NOT_INCLUDED} sentences about what is left out, each on one line of ${MIN_SENTENCE} to ${MAX_SENTENCE} characters.`,
    },
  }),
});

export type PromisesAnswer =
  | { ok: true; promises: Promises }
  | { ok: false; code: 'promises_unreadable'; why: string; tech: string };

/** A list of texts, each trimmed, or null. Anything that is not a text is left for the check to refuse. */
const trimmed = (v: unknown): string[] | null => (Array.isArray(v) ? (v as unknown[]).map((s) => (typeof s === 'string' ? s.trim() : s) as string) : null);

/** Check the answer: two lists that may be shown, or nothing of them. Never throws. */
export function readPromises(raw: unknown): PromisesAnswer {
  const no = (tech: string): PromisesAnswer => ({ ok: false, code: 'promises_unreadable', why: words('promises_unreadable').plain, tech });
  const shape = `${words('promises_unreadable').tech}: not the asked form`;
  try {
    if (!isObj(raw) || !hasExactly(raw, ['promises']) || !isObj(raw.promises) || !hasExactly(raw.promises, ['promises', 'not_included'])) return no(shape);
    const promises = trimmed(raw.promises.promises);
    const not_included = trimmed(raw.promises.not_included);
    if (promises === null || not_included === null) return no(shape);
    const checked = checkPromises({ promises, not_included });
    return checked.ok ? { ok: true, promises: { promises, not_included } } : no(`${words('promises_unreadable').tech}: ${checked.why}`);
  } catch {
    return no(shape);
  }
}

/**
 * What the model is asked. `kept` is the titles of the mock's screens and the texts of the added parts the person kept.
 * Everything a person or a model wrote goes in as JSON data, in the last line. Long texts are cut so that the whole
 * prompt stays within PROMISES_PROMPT_MAX.
 */
export function promisesPrompt({ idea, answered, summary, kept }: {
  idea: string; answered: Answered[]; summary: { name: string; text: string }; kept: string[];
}): string {
  const asked = [
    'A person wants to start a software project. Write the promises their app must keep, and what is not included.',
    'They do not program: use plain words they understand, and no technical terms.',
    "Each promise is a sentence they can check by using the app, such as 'You can log in with your own password.'",
    'Say what the app does, never how it is built.',
    `Give ${MIN_PROMISES} to ${MAX_PROMISES} promises in \`promises\`, and in \`not_included\` 0 to ${MAX_NOT_INCLUDED} sentences about what is left out, such as 'You cannot pay for anything in the app.'`,
    `Each sentence is one line of ${MIN_SENTENCE} to ${MAX_SENTENCE} characters, begins with a capital letter and ends with a full stop. No two are the same.`,
    'A sentence with "<", ">" or "/", a web or mail address, a file name, a command or the name of an AI model is not used, and then none of them is.',
    '`kept` holds the screens of the mock they tried and the added things they chose to keep: the promises cover them.',
    'A question with `decide_for_me` instead of an answer was left to you: choose the simplest sensible option.',
    DATA_WARNING,
  ];
  // `share` is halved until it fits: text that JSON escapes can grow to several times its length.
  for (let share = 1; ; share /= 2) {
    const cut = (text: string, max: number) => first(String(text), Math.floor(max * share));
    const prompt = [...asked, asData({
      idea: cut(idea, MAX_IDEA),
      answered: answeredData(answered.slice(0, MAX_ROUNDS * MAX_QUESTIONS).map((a) => ({ ...a, question: cut(a.question, MAX_QUESTION), answer: cut(a.answer, MAX_ANSWER) }))),
      summary: { name: cut(summary.name, MAX_NAME), text: cut(summary.text, MAX_TEXT) },
      kept: kept.slice(0, MAX_KEPT).map((k) => cut(k, MAX_ADDED_TEXT)),
    })].join('\n');
    if (prompt.length <= PROMISES_PROMPT_MAX || share < 0.01) return prompt;
  }
}
