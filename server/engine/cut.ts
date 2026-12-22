// Cutting a long text. A plain slice counts UTF-16 units and can split a character such as an emoji in two.

/** The first `max` characters, counted by code point, so that none is split in half. */
export const first = (text: string, max: number): string => Array.from(text).slice(0, max).join('');
