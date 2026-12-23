// "Try the mock" (docs/PRODUCT.md "From idea to a working app", step 3), the machine's half: what a model is asked, the form
// it answers in, and how the answer is read. Nothing calls this yet: the server's job and the screen come later. The answer
// is model output and never trusted: only the schema's keys are read, the mock is checked (shared/locked-mock.ts), and a
// refusal is one fixed plain sentence that never repeats anything the model wrote. No database, job or route here.
import {
  MAX_ADDED, MAX_ADDED_TEXT, MAX_MOCK_CSS, MAX_MOCK_HTML, MAX_SCREENS, MAX_SCREEN_ID, MAX_SCREEN_TITLE, MIN_SCREENS, checkMock,
} from '../../../shared/locked-mock.ts';
import type { Mock, MockAdded, MockScreen } from '../../../shared/locked-mock.ts';
import { LOCKED_ATTRIBUTES, LOCKED_INPUT_TYPES, LOCKED_TAGS } from '../../../shared/locked-page.ts';
import type { Answered } from '../../../shared/start-talk.ts';
import { words } from '../../../shared/words.ts';
import { DATA_WARNING, answeredData, asData, filled, hasExactly, isObj, object, oneLine } from './start.ts';

export const MOCK_SCHEMA = object({
  mock: object({
    css: { type: 'string', description: `The styles of all the screens, at most ${MAX_MOCK_CSS} characters.` },
    screens: {
      type: 'array', minItems: MIN_SCREENS, maxItems: MAX_SCREENS,
      items: object({
        id: { type: 'string', description: `Lower-case letters, digits and "-", starting with a letter, at most ${MAX_SCREEN_ID} characters.` },
        title: { type: 'string', description: `The name of the screen. One line, at most ${MAX_SCREEN_TITLE} characters.` },
        html: { type: 'string', description: `What goes on this screen, at most ${MAX_MOCK_HTML} characters.` },
      }),
    },
    added: {
      type: 'array', maxItems: MAX_ADDED,
      items: object({
        screen: { type: 'string', description: 'The id of the screen it is on.' },
        part: { type: 'string', description: 'The id of the element that shows it.' },
        text: { type: 'string', description: `What was added, in plain words. One line, at most ${MAX_ADDED_TEXT} characters.` },
      }),
    },
  }),
});

export type MockAnswer = { ok: true; mock: Mock } | { ok: false; code: 'mock_unreadable'; why: string };

/** Every entry of a list of at most `max` read, or null when one cannot be. */
function each<T>(raw: unknown, max: number, read: (entry: Record<string, unknown>) => T | null): T[] | null {
  if (!Array.isArray(raw) || raw.length > max) return null;
  const out: T[] = [];
  for (const entry of raw as unknown[]) {
    const value = isObj(entry) ? read(entry) : null;
    if (value === null) return null;
    out.push(value);
  }
  return out;
}

function readScreen(raw: Record<string, unknown>): MockScreen | null {
  if (!hasExactly(raw, ['id', 'title', 'html'])) return null;
  const title = oneLine(raw.title, MAX_SCREEN_TITLE);
  const html = filled(raw.html, MAX_MOCK_HTML);
  return typeof raw.id !== 'string' || title === null || html === null ? null : { id: raw.id, title, html };
}

function readAdded(raw: Record<string, unknown>): MockAdded | null {
  if (!hasExactly(raw, ['screen', 'part', 'text'])) return null;
  const text = oneLine(raw.text, MAX_ADDED_TEXT);
  return typeof raw.screen !== 'string' || typeof raw.part !== 'string' || text === null ? null : { screen: raw.screen, part: raw.part, text };
}

/** Check the answer: a complete mock that may be shown, or nothing of it. Never throws. */
export function readMock(raw: unknown): MockAnswer {
  const no: MockAnswer = { ok: false, code: 'mock_unreadable', why: words('mock_unreadable').plain };
  try {
    if (!isObj(raw) || !hasExactly(raw, ['mock']) || !isObj(raw.mock) || !hasExactly(raw.mock, ['css', 'screens', 'added'])) return no;
    const css = filled(raw.mock.css, MAX_MOCK_CSS);
    const screens = each(raw.mock.screens, MAX_SCREENS, readScreen);
    const added = each(raw.mock.added, MAX_ADDED, readAdded);
    if (css === null || screens === null || added === null) return no;
    const mock = { css, screens, added };
    return checkMock(mock).ok ? { ok: true, mock } : no;
  } catch {
    return no;
  }
}

/**
 * What the model is asked. `kept` and `removed` are the plain texts of parts added before that the person kept or removed.
 * Everything a person or a model wrote goes in as JSON data, in the last line.
 */
export function mockPrompt({ idea, answered, summary, look, kept, removed }: {
  idea: string; answered: Answered[]; summary: { name: string; text: string };
  look: { name: string; line: string; css: string; html: string }; kept: string[]; removed: string[];
}): string {
  return [
    'A person wants to start a software project. Make a mock of their app that they can click through.',
    `Make ${MIN_SCREENS} to ${MAX_SCREENS} screens for a phone, 390 px wide: only those that are needed to see how the app is used.`,
    '`look` is the look they chose, drawn on the main screen. Keep its style on every screen.',
    'Fill the screens with believable content that fits their idea, in words they understand.',
    `Each screen has an id (lower-case letters, digits and "-", starting with a letter, at most ${MAX_SCREEN_ID} characters), a title (one line, at most ${MAX_SCREEN_TITLE} characters)`,
    `and html (at most ${MAX_MOCK_HTML} characters). No two ids are the same, and no two titles. The css (at most ${MAX_MOCK_CSS} characters) is used by all the screens.`,
    'The first screen is the one shown first. A list of all the screens by their titles is put above them for you.',
    'To open another screen, write <label for="vm-go-ID">, where ID is the id of that screen, and style the label like a button or a link.',
    'Put no button or input inside such a label: it would then not open the screen. No scripts are run, so nothing else does anything.',
    'A mock that breaks any of these rules is not used:',
    `In html, only these tags: ${LOCKED_TAGS.join(', ')}.`,
    `Only these attributes, and those starting with aria-: ${LOCKED_ATTRIBUTES.join(', ')}. Every value is in double quotes.`,
    `The type of an input is one of: ${LOCKED_INPUT_TYPES.join(', ')}. No comments. Write &lt; where the words need a "<".`,
    'Close every tag you open, on the same screen and in order (br, hr and input are never closed). No button inside a button, no select inside a select.',
    'In a table, only thead, tbody or tr stand directly, in thead or tbody only tr, and in tr only th or td; these five stand nowhere else. A select holds only option, and an option holds no tag.',
    'An id holds only letters, digits, "-" and "_", and is used once in the whole mock. A `for` names an id on the same screen, except to open a screen.',
    'Never write "vm-" anywhere else, in html or css.',
    'No style attributes: all styling is in css. No scripts, pictures, links or web addresses.',
    'In css, no "<", no backslash, and no url(), image-set(), src(), expression(), @import, @font-face or @namespace.',
    'List in `added` whatever they did not ask for: the id of its screen, the id of the element that shows it, and what it is in plain words',
    `(one line, at most ${MAX_ADDED_TEXT} characters). At most ${MAX_ADDED} entries, each with an element of its own, so add no more than that.`,
    '`kept` holds things added before that they chose to keep: put them in, and do not list them in `added` again.',
    '`removed` holds things they removed: leave them out and do not suggest them again.',
    DATA_WARNING,
    asData({
      idea: String(idea),
      answered: answeredData(answered),
      summary: { name: String(summary.name), text: String(summary.text) },
      look: { name: String(look.name), line: String(look.line), css: String(look.css), html: String(look.html) },
      kept: kept.map(String),
      removed: removed.map(String),
    }),
  ].join('\n');
}
