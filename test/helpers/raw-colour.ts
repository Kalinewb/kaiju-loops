// One scanner for AGENTS.md rule 10 (markup never holds a raw colour). Shared by the web colour tests.

// A hex colour (3, 4, 6 or 8 digits), except a `#` that opens an href (an anchor such as href="#top").
const HEX = /(?<!href=["'{`])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{4}|[0-9a-f]{3})\b/i;
const FUNCTIONS = /\b(?:rgba?|hsla?|oklch)\(/i;
const ARBITRARY = /\b[a-z-]+-\[(?:#|rgba?|hsla?|oklch)/i;
// Tailwind palette and black/white classes, e.g. bg-red-500, text-white. Token classes (bg-panel, text-warn) do not match.
const PALETTE = /(?<![\w-])(?:bg|text|border|ring|fill|stroke|outline|from|to|via|divide|shadow|decoration|accent|caret)-(?:white|black|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3})(?![\w-])/;
// A CSS colour keyword set in a style prop: color: 'red', backgroundColor: "white".
const KEYWORD = /\b(?:color|background|backgroundColor|borderColor)\s*:\s*['"`](?:red|white|black|blue|green|yellow|orange|purple|pink|gray|grey|cyan|magenta|brown|navy|teal|maroon|lime|olive|silver|gold|aqua|fuchsia|indigo|violet|crimson|coral|salmon|tomato)['"`]/i;

/** True when the line holds a raw colour (hex, rgb/hsl/oklch, an arbitrary [#..] value). */
export function holdsRawColour(line: string): boolean {
  return HEX.test(line) || FUNCTIONS.test(line) || ARBITRARY.test(line);
}

/** True when the line holds a Tailwind palette or black/white colour class. */
export function holdsPaletteClass(line: string): boolean {
  return PALETTE.test(line);
}

/** True when the line sets a CSS colour keyword in a style prop. */
export function holdsColourKeyword(line: string): boolean {
  return KEYWORD.test(line);
}
