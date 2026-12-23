// "Try the mock" (docs/PRODUCT.md "From idea to a working app", step 3), the checked half: up to five example screens that
// can be clicked through, made into one locked page. Nothing calls this yet: the server's job and the screen come later.
//
// A model writes the screens, so they are never trusted and, as in locked-page.ts, refused and never repaired. It is clicked
// without scripts: our own code writes one radio input per screen in front of the screens, and css that shows only the
// screen whose input is checked. A label with for="vm-go-<screen>" in the model's html then opens that screen. Pure: no I/O.
import { checkLockedPart, escaped, lockedDocument, lockedTags } from './locked-page.ts';
import type { LockedTag } from './locked-page.ts';

export const MIN_SCREENS = 2;
export const MAX_SCREENS = 5;
export const MAX_MOCK_CSS = 12000;
export const MAX_MOCK_HTML = 12000;
export const MAX_SCREEN_ID = 30;
export const MAX_SCREEN_TITLE = 40;
export const MAX_ADDED = 8;
export const MAX_ADDED_TEXT = 160;

export interface MockScreen { id: string; title: string; html: string }
/** Something the person did not ask for: the element with the id `part` on `screen`, and what it is in plain words. */
export interface MockAdded { screen: string; part: string; text: string }
export interface Mock { css: string; screens: MockScreen[]; added: MockAdded[] }

export type MockCheck = { ok: true } | { ok: false; why: string };

const SCREEN_ID = new RegExp(`^[a-z][a-z0-9-]{0,${MAX_SCREEN_ID - 1}}$`);
/** An id in a screen. Nothing a browser would read as another text, and safe to name in our css. */
const PART_ID = /^[A-Za-z0-9_-]+$/;
/** The tags that are never closed. A browser ignores an end tag for one, or reads "</br>" as another break. */
const VOID = ['br', 'hr', 'input'];
/**
 * What may stand directly in these tags. Anything else there makes a browser move it or close what is around it, up to the
 * screen's own section. The tags of a table stand nowhere else.
 */
const HOLDS: Record<string, readonly string[]> = {
  table: ['thead', 'tbody', 'tr'], thead: ['tr'], tbody: ['tr'], tr: ['th', 'td'], select: ['option'], option: [],
};
const TABLE_PARTS = ['thead', 'tbody', 'tr', 'th', 'td'];
/** The start of every name our own code writes. */
const OURS = 'vm-';
const OPENS = 'vm-go-';

const isLine = (text: string, max: number) => text.trim().length > 0 && text.length <= max && !/[\r\n\u2028\u2029]/.test(text);
const times = (text: string) => text.split(OURS).length - 1;
/** A value with its numbered characters read as a browser reads them: "&#118;" is a "v" to it. */
const asRead = (value: string) => value.replace(/&#(?:[xX]([0-9a-fA-F]+)|([0-9]+));?/g, (all, hex: string | undefined, dec: string | undefined) => {
  const code = hex === undefined ? Number(dec) : parseInt(hex, 16);
  return code <= 0x10ffff ? String.fromCodePoint(code) : all;
});

/**
 * Why the tags of a screen could leave its own section, or null. Every tag is closed on its own screen and in order, and a
 * table and a select are written in their plain form. A button inside a button makes a browser close what lies between,
 * so that is refused too.
 */
function nestingProblem(tags: LockedTag[]): string | null {
  const unclosed = 'a tag that is not closed in order on its screen';
  const open: string[] = [];
  for (const { tag, closing } of tags) {
    const isVoid = VOID.includes(tag);
    // A browser reads "</br>" as a tag of its own, so a void tag is placed by the same rule however it is written.
    if (!closing || isVoid) {
      const holds = HOLDS[open[open.length - 1] ?? ''];
      if (holds ? !holds.includes(tag) : TABLE_PARTS.includes(tag)) return 'a tag where a table or a select may not have it';
    }
    if (isVoid) continue;
    if (closing) {
      if (open.pop() !== tag) return unclosed;
    } else {
      if (tag === 'button' && open.includes(tag)) return unclosed;
      open.push(tag);
    }
  }
  return open.length === 0 ? null : unclosed;
}

/** Whether this mock may be shown. The reason is technical, short and never repeats the mock's text. */
export function checkMock(mock: Mock): MockCheck {
  const no = (why: string): MockCheck => ({ ok: false, why: `mock: ${why}` });
  const { css, screens, added } = mock;
  if (screens.length < MIN_SCREENS || screens.length > MAX_SCREENS) return no(`not ${MIN_SCREENS} to ${MAX_SCREENS} screens`);
  if (css.length > MAX_MOCK_CSS) return no('the css is too long');
  if (css.includes(OURS)) return no('the css uses a name that is ours');
  if (screens.some((s) => !SCREEN_ID.test(s.id))) return no('a screen id that is not allowed');
  if (screens.some((s) => !isLine(s.title, MAX_SCREEN_TITLE))) return no('a screen title that is empty, too long or not one line');
  const screenIds = new Set(screens.map((s) => s.id));
  if (screenIds.size !== screens.length) return no('two screens with the same id');
  if (new Set(screens.map((s) => s.title.trim().replace(/\s+/g, ' ').toLowerCase())).size !== screens.length) return no('two screens with the same title');

  const all = new Set<string>();
  const onScreen = new Map<string, Set<string>>();
  for (const { id: screen, html } of screens) {
    if (html.length > MAX_MOCK_HTML) return no('the html of a screen is too long');
    if (html.trim() === '') return no('an empty screen');
    const locked = checkLockedPart({ html, css });
    if (!locked.ok) return no(locked.why);
    const tags = lockedTags(html);
    const misplaced = nestingProblem(tags);
    if (misplaced !== null) return no(misplaced);

    const ids = new Set<string>();
    const named: string[] = [];
    let opening = 0;
    for (const { attributes } of tags) {
      for (const [name, value] of attributes) {
        const opens = name === 'for' && value.startsWith(OPENS) && screenIds.has(value.slice(OPENS.length));
        if (opens) opening += times(value);
        else if (asRead(value).includes(OURS)) return no('the html uses a name that is ours');
        else if (name === 'for') named.push(value);
        if (name !== 'id') continue;
        if (!PART_ID.test(value)) return no('an id that is not only letters, digits, "-" and "_"');
        if (all.has(value)) return no('the same id twice');
        all.add(value);
        ids.add(value);
      }
    }
    // Also in the words on the screen: the only "vm-" left are those in the labels that open a screen.
    if (times(html) !== opening) return no('the html uses a name that is ours');
    if (named.some((value) => !ids.has(value))) return no('a "for" that names nothing on its screen');
    onScreen.set(screen, ids);
  }

  if (added.length > MAX_ADDED) return no(`more than ${MAX_ADDED} added parts`);
  if (added.some((a) => !isLine(a.text, MAX_ADDED_TEXT))) return no('an added part whose text is empty, too long or not one line');
  if (added.some((a) => !onScreen.get(a.screen)?.has(a.part))) return no('an added part that is not on its screen');
  if (new Set(added.map((a) => a.part)).size !== added.length) return no('the same added part twice');
  return { ok: true };
}

/** Declarations that set each of these properties to "none", whatever the model writes. */
const none = (...names: string[]) => names.map((name) => `${name}:none!important`).join(';');
const MOVES = ['transform', 'translate', 'scale', 'rotate'];
const SEEN = 'visibility:visible!important;opacity:1!important';
/** For the page, the list and its labels: nothing shrinks, widens, cuts off, moves away or leaves them undrawn. */
const WHOLE = `height:auto!important;max-height:none!important;width:auto!important;max-width:none!important;min-height:0!important;min-width:0!important;columns:auto!important;margin:0!important;overflow:visible!important;float:none!important;contain:none!important;content-visibility:visible!important;zoom:1!important;${none(...MOVES, 'filter', 'clip-path', 'mask', 'offset-path')}`;
/** For the list of screens and its labels also: their words stay readable and nothing stops a press. */
const PRESSABLE = `${WHOLE};container-type:normal!important;text-indent:0!important;letter-spacing:normal!important;line-height:1.4!important;writing-mode:horizontal-tb!important;pointer-events:auto!important;interactivity:auto!important;font-size:16px!important;font-size-adjust:none!important;word-spacing:normal!important;content:normal!important;white-space:normal!important;overflow-wrap:anywhere!important`;
/** What the model draws before or after these could lie over the list and take every press. */
const DRAWN_AROUND = ['html', 'body', '.vm-nav', '.vm-nav label', 'input.vm-go'].flatMap((selector) => [`${selector}::before`, `${selector}::after`]).join(',');

/**
 * Our own styles. They stand before the model's and in a layer of their own, so that what is marked `!important` here wins
 * over anything the model writes. The rest the look may restyle.
 */
function ownCss({ screens, added }: Mock, removed: ReadonlySet<string>, kept: ReadonlySet<string>): string {
  return [
    '@layer vm-own{',
    // Out of sight but not hidden, so that the keyboard reaches it: the arrow keys then move between the screens.
    'input.vm-go{display:block!important;visibility:visible!important;position:fixed!important;top:0!important;left:0!important;width:1px!important;height:1px!important;margin:0!important;opacity:0!important}',
    // Whatever the model writes, the page and the list of screens stay in sight, and the list lies above every screen.
    `html,body{display:block!important;position:static!important;${SEEN};${WHOLE};padding:0!important;border:0!important}`,
    `.vm-nav{display:flex!important;flex-wrap:wrap!important;gap:8px!important;padding:8px!important;border-width:0!important;position:relative!important;inset:auto!important;z-index:2147483647!important;${SEEN};${PRESSABLE}}`,
    // Its minimum sizes stand after PRESSABLE, which sets them to 0.
    `.vm-nav label{display:flex!important;position:static!important;inset:auto!important;align-items:center;justify-content:center;padding:0 12px!important;border:1px solid;border-radius:8px;cursor:pointer;${SEEN};${PRESSABLE};min-height:44px!important;min-width:44px!important;border-width:1px!important}`,
    `${DRAWN_AROUND}{display:none!important}`,
    '.vm-screen{display:none!important}',
    // What a screen fixes in place then stays inside its section and under the list.
    `.vm-screen{position:relative!important;inset:auto!important;z-index:0!important;contain:paint!important;${none(...MOVES)}}`,
    ...screens.flatMap(({ id }) => {
      const input = `[id="${OPENS}${id}"]`;
      const label = `.vm-nav label[for="${OPENS}${id}"]`;
      return [
        `${input}:checked~[id="vm-screen-${id}"]{display:block!important}`,
        `${input}:checked~${label}{font-weight:700!important;text-decoration:underline!important}`,
        `${input}:focus-visible~${label}{outline:3px solid currentColor!important}`,
      ];
    }),
    // The outline marks what is still to be decided, so a kept part has none from us.
    ...added.flatMap(({ part }) => {
      if (removed.has(part)) return [`[id="${part}"]{display:none!important}`];
      return kept.has(part) ? [] : [`[id="${part}"]{outline:2px dashed currentColor!important;outline-offset:2px}`];
    }),
    '}',
  ].join('\n');
}

/**
 * The whole page of a mock, under the same policy and check as any locked page. The parts in `removed` are not shown, those
 * in `kept` are left as the look draws them, and the other added parts are outlined. Throws when the mock is not ok or a
 * removed or kept part is not among the added ones.
 */
export function lockedMock({ title, mock, removed, kept = [] }: { title: string; mock: Mock; removed: readonly string[]; kept?: readonly string[] }): string {
  const checked = checkMock(mock);
  if (!checked.ok) throw new Error(`locked page refused: ${checked.why}`);
  const isAdded = (part: string) => mock.added.some((a) => a.part === part);
  if (!removed.every(isAdded)) throw new Error('locked page refused: mock: a removed part that was not added');
  if (!kept.every(isAdded)) throw new Error('locked page refused: mock: a kept part that was not added');
  const html = [
    ...mock.screens.map((s, i) => `<input type="radio" class="vm-go" name="vm-go" id="${OPENS}${s.id}" aria-label="${escaped(s.title)}"${i === 0 ? ' checked' : ''}>`),
    '<nav class="vm-nav" aria-label="Screens">',
    ...mock.screens.map((s) => `<label for="${OPENS}${s.id}">${escaped(s.title)}</label>`),
    '</nav>',
    ...mock.screens.map((s) => `<section class="vm-screen" id="vm-screen-${s.id}" aria-label="${escaped(s.title)}">\n${s.html}\n</section>`),
  ].join('\n');
  return lockedDocument({ title, html, css: `${ownCss(mock, new Set(removed), new Set(kept))}\n${mock.css}` });
}

/** One of our own radio inputs as lockedMock writes it. The model cannot write one: "vm-" is refused in its screens. */
const OUR_INPUT = /(<input type="radio" class="vm-go" name="vm-go" id="vm-go-([a-z0-9-]+)" aria-label="[^"]*")(?: checked)?>/g;

/**
 * What stands inside the body of a mock's page, opened on `screen` instead: only the `checked` of our own radio inputs
 * moves. A screen the page does not have changes nothing.
 */
export function openedAt(html: string, screen: string): string {
  if (![...html.matchAll(OUR_INPUT)].some((found) => found[2] === screen)) return html;
  return html.replace(OUR_INPUT, (_, input: string, id: string) => `${input}${id === screen ? ' checked' : ''}>`);
}
