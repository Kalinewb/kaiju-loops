// A page written by a model is never trusted. A part of it (html and css) is checked against a list of what is allowed, and
// anything else is refused, never repaired. The whole page then forbids by its own policy that anything is loaded or run;
// whoever shows it must still show it in a locked frame. Pure: no I/O.

export const LOCKED_TAGS: readonly string[] = [
  'header', 'main', 'footer', 'nav', 'section', 'article', 'aside', 'div', 'span', 'p', 'h1', 'h2', 'h3', 'h4',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'strong', 'em', 'small', 'br', 'hr', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'button', 'label', 'input', 'textarea', 'select', 'option', 'figure', 'figcaption',
];
/** Besides these, an attribute starting with `aria-`. */
export const LOCKED_ATTRIBUTES: readonly string[] = [
  'class', 'id', 'for', 'type', 'value', 'placeholder', 'rows', 'checked', 'disabled', 'name', 'title', 'role', 'colspan', 'rowspan',
];
export const LOCKED_INPUT_TYPES: readonly string[] = ['text', 'search', 'email', 'number', 'date', 'time', 'checkbox', 'radio', 'range'];
/** The only attributes that may stand without a value. */
const BARE: readonly string[] = ['checked', 'disabled'];

export type LockedCheck = { ok: true } | { ok: false; why: string };

// All sticky, and only HTML's own white space: what a browser reads as one name is never read here as two pieces.
const CLOSING = /<\/([a-z][a-z0-9]*)[\t\n\f\r ]*>/y;
const OPENING = /<([a-z][a-z0-9]*)/y;
const ATTRIBUTE = /[\t\n\f\r ]+([a-z][a-z-]*)(?:[\t\n\f\r ]*=[\t\n\f\r ]*"([^"<]*)")?/y;
const TAG_END = /[\t\n\f\r ]*\/?>/y;

const NOT_A_TAG = 'html: a "<" that does not begin an allowed tag';

const match = (pattern: RegExp, text: string, at: number) => {
  pattern.lastIndex = at;
  return pattern.exec(text);
};

/** Reads one tag starting at the "<" at `at`: where it ends, or why it is refused. */
function readTag(html: string, at: number): number | string {
  const closing = match(CLOSING, html, at);
  if (closing) return LOCKED_TAGS.includes(closing[1]!) ? CLOSING.lastIndex : NOT_A_TAG;
  const tag = match(OPENING, html, at)?.[1];
  if (tag === undefined || !LOCKED_TAGS.includes(tag)) return NOT_A_TAG;
  let end = OPENING.lastIndex;
  for (let found = match(ATTRIBUTE, html, end); found; found = match(ATTRIBUTE, html, end)) {
    end = ATTRIBUTE.lastIndex;
    const [, name, value] = found as unknown as [string, string, string | undefined];
    if (!LOCKED_ATTRIBUTES.includes(name) && !/^aria-[a-z]+$/.test(name)) return 'html: an attribute that is not allowed';
    if (value === undefined && !BARE.includes(name)) return 'html: an attribute without a value in double quotes';
    if (tag === 'input' && name === 'type' && !LOCKED_INPUT_TYPES.includes(value ?? '')) return 'html: an input type that is not allowed';
  }
  return match(TAG_END, html, end) ? TAG_END.lastIndex : 'html: a tag that is not written as allowed, or not closed';
}

const LOADS_OR_RUNS = /url\(|image-set\(|src\(|expression\(|@import|@font-face|@namespace/;

function cssProblem(css: string): string | null {
  if (css.includes('<')) return 'css: a "<"';
  if (css.includes('\\')) return 'css: a backslash';
  // Read with its comments and without them: a "/*" inside a quoted text starts no comment, so must not hide what follows.
  const readings = [css, css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '')];
  return readings.some((r) => LOADS_OR_RUNS.test(r.replace(/[\s\u0000-\u001f]+/g, '').toLowerCase()))
    ? 'css: something that loads a file or runs code' : null;
}

/** Whether this part may be shown. The reason is technical, short and never repeats the page's text. */
export function checkLockedPart({ html, css }: { html: string; css: string }): LockedCheck {
  let at = html.indexOf('<');
  while (at !== -1) {
    const next = readTag(html, at);
    if (typeof next === 'string') return { ok: false, why: next };
    at = html.indexOf('<', next);
  }
  const why = cssProblem(css);
  return why === null ? { ok: true } : { ok: false, why };
}

/** One tag of a part. As in a browser, the first of two attributes with one name counts. */
export interface LockedTag { tag: string; closing: boolean; attributes: Map<string, string> }

/**
 * The tags of a part that `checkLockedPart` allows, in order, read by the same patterns. What a textarea holds is text to a
 * browser, so no tag is read there.
 */
export function lockedTags(html: string): LockedTag[] {
  const tags: LockedTag[] = [];
  let inText = false;
  // In an allowed part every "<" begins a tag: no value can hold one.
  for (let at = html.indexOf('<'); at !== -1; at = html.indexOf('<', at + 1)) {
    const end = match(CLOSING, html, at)?.[1];
    if (inText && end !== 'textarea') continue;
    const tag = end ?? match(OPENING, html, at)![1]!;
    const attributes = new Map<string, string>();
    if (end === undefined) {
      let from = OPENING.lastIndex;
      for (let found = match(ATTRIBUTE, html, from); found; found = match(ATTRIBUTE, html, from)) {
        from = ATTRIBUTE.lastIndex;
        if (!attributes.has(found[1]!)) attributes.set(found[1]!, found[2] ?? '');
      }
    }
    inText = end === undefined && tag === 'textarea';
    tags.push({ tag, closing: end !== undefined, attributes });
  }
  return tags;
}

export const escaped = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The whole page around a checked part. Throws when the part is not allowed. */
export function lockedDocument({ title, html, css }: { title: string; html: string; css: string }): string {
  const checked = checkLockedPart({ html, css });
  if (!checked.ok) throw new Error(`locked page refused: ${checked.why}`);
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    // First in the head: a policy covers only what comes after it.
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escaped(title)}</title>`,
    '<style>*{box-sizing:border-box}body{margin:0;font-family:system-ui,sans-serif;line-height:1.4}</style>',
    `<style>${css}</style>`,
    '</head>',
    '<body>',
    html,
    '</body>',
    '</html>',
  ].join('\n');
}
