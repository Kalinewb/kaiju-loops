// "Choose a look" (docs/PRODUCT.md "From idea to a working app", step 2), the checked half. A model draws the app's main
// screen three times. The pages are model output and never trusted: only the schema's keys are read, every part is checked
// against the list of what a locked page allows, and a refusal is one fixed plain sentence that never repeats anything the
// model wrote. No database, job or route here: server/engine/looks-job.ts makes the job and reads what is stored,
// server/engine/claim.ts hands it out and server/routes/project-looks.ts serves the screen.
import { LOCKED_ATTRIBUTES, LOCKED_INPUT_TYPES, LOCKED_TAGS, checkLockedPart } from '../../../shared/locked-page.ts';
import type { LooksOpinion } from '../../../shared/runner-api.ts';
import type { Answered } from '../../../shared/start-talk.ts';
import { words } from '../../../shared/words.ts';
import { DATA_WARNING, answeredData, asData, filled, hasExactly, isObj, object, oneLine } from './start.ts';

export const LOOKS = 3;
export const MAX_LOOK_NAME = 40;
export const MAX_LOOK_LINE = 160;
export const MAX_LOOK_CSS = 8000;
export const MAX_LOOK_HTML = 12000;

export const LOOKS_SCHEMA = object({
  looks: {
    type: 'array', minItems: LOOKS, maxItems: LOOKS,
    items: object({
      name: { type: 'string', description: `A short name for the look. One line, at most ${MAX_LOOK_NAME} characters.` },
      line: { type: 'string', description: `What is special about it. One line, at most ${MAX_LOOK_LINE} characters.` },
      css: { type: 'string', description: `The styles of the screen, at most ${MAX_LOOK_CSS} characters.` },
      html: { type: 'string', description: `What goes inside the body of the page, at most ${MAX_LOOK_HTML} characters.` },
    }),
  },
});

export interface Look { name: string; line: string; css: string; html: string }
export type LooksAnswer = { ok: true; looks: Look[] } | { ok: false; code: 'looks_unreadable'; why: string };

function readLook(raw: unknown): Look | null {
  if (!isObj(raw) || !hasExactly(raw, ['name', 'line', 'css', 'html'])) return null;
  const name = oneLine(raw.name, MAX_LOOK_NAME);
  const line = oneLine(raw.line, MAX_LOOK_LINE);
  const css = filled(raw.css, MAX_LOOK_CSS);
  const html = filled(raw.html, MAX_LOOK_HTML);
  if (name === null || line === null || css === null || html === null) return null;
  return checkLockedPart({ html, css }).ok ? { name, line, css, html } : null;
}

/** Check the answer: three complete looks with different names, each allowed in a locked page, or none. Never throws. */
export function readLooks(raw: unknown): LooksAnswer {
  const no: LooksAnswer = { ok: false, code: 'looks_unreadable', why: words('looks_unreadable').plain };
  try {
    if (!isObj(raw) || !hasExactly(raw, ['looks']) || !Array.isArray(raw.looks) || raw.looks.length !== LOOKS) return no;
    const looks: Look[] = [];
    for (const entry of raw.looks as unknown[]) {
      const look = readLook(entry);
      if (!look) return no;
      looks.push(look);
    }
    const names = new Set(looks.map((l) => l.name.replace(/\s+/g, ' ').toLowerCase()));
    return names.size === LOOKS ? { ok: true, looks } : no;
  } catch {
    return no;
  }
}

const seen = (looks: LooksOpinion['liked']) => looks.map(({ name, line }) => ({ name, line }));

/** What the model is asked. Everything a person or a model wrote goes in as JSON data, in the last line. */
export function looksPrompt({ idea, answered, summary, opinion }: {
  idea: string; answered: Answered[]; summary: { name: string; text: string }; opinion?: LooksOpinion | null;
}): string {
  return [
    'A person wants to start a software project. Draw the main screen of their app three times, so that they can choose a look.',
    'Draw it for a phone, 390 px wide.',
    'Make the three very different from each other, in layout and mood and not only in colour.',
    'Fill them with believable content that fits their idea, in words they understand.',
    `Each look has a name (one line, at most ${MAX_LOOK_NAME} characters), one line about what is special about it (at most ${MAX_LOOK_LINE} characters),`,
    `css (at most ${MAX_LOOK_CSS} characters) and html (at most ${MAX_LOOK_HTML} characters), which goes inside the body of the page. The three names differ.`,
    'A screen that breaks any of these rules is not used:',
    `In html, only these tags: ${LOCKED_TAGS.join(', ')}.`,
    `Only these attributes, and those starting with aria-: ${LOCKED_ATTRIBUTES.join(', ')}. Every value is in double quotes.`,
    `The type of an input is one of: ${LOCKED_INPUT_TYPES.join(', ')}. No comments. Write &lt; where the words need a "<".`,
    'No style attributes: all styling is in css. No scripts, pictures, links or web addresses.',
    'In css, no "<", no backslash, and no url(), image-set(), src(), expression(), @import, @font-face or @namespace.',
    ...(opinion
      ? ['They have seen looks before. `opinion` says which they liked, which they did not, and what they wrote. Keep what they liked, move away from what they did not, and still make the three very different.']
      : []),
    DATA_WARNING,
    asData({
      idea: String(idea),
      answered: answeredData(answered),
      summary: { name: String(summary.name), text: String(summary.text) },
      ...(opinion ? { opinion: { liked: seen(opinion.liked), disliked: seen(opinion.disliked), note: String(opinion.note) } } : {}),
    }),
  ].join('\n');
}
