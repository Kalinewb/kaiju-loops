// How a file name is written in a log line or a recorded reason. Pure: no I/O.

/** Controls, the line and paragraph separators, and the characters that turn the direction of a text. */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
/** The same, to replace each of them. */
const EVERY_UNSAFE = new RegExp(UNSAFE, 'g');

/** A file name as a log line or a sentence writes it: one with a line break must not pass for a line of its own. */
export const shownPath = (path: string) => (UNSAFE.test(path)
  // JSON.stringify escapes only the characters below U+0020 of these, so the others are escaped here.
  ? JSON.stringify(path).replace(EVERY_UNSAFE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
  : path);
