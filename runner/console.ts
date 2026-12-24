// What the runner prints to its console ends up in the machine's journal, which is a log too: an error text can carry an
// address with a sign-in, the runner's token or a provider key. Every such line goes through here, and so do the error
// text of a broken job and of a failed provider check before they are sent to the server. The details of a result, which
// can quote git or an agent, have the sign-ins in their addresses hidden with hideInAddresses.
import { addressSecrets, hiddenForms, proxySecrets, redact } from './hide-secrets.ts';

// Kept for as long as the process runs: a report of an ended job can still wait to be sent, and fail with its key in it.
const values = new Set<string>();
const sources = new Set<() => Iterable<string>>();

/** Hides this from every console line from now on: a secret, or a function that reads this machine's secrets each time. */
export function hideOnConsole(secret: string | (() => Iterable<string>)): void {
  if (typeof secret === 'string') values.add(secret);
  else sources.add(secret);
}

/**
 * Up to the next space, so that a password may hold a quote; and up to the next quote, for an address that stands in quotes.
 * A search starts only where a word of scheme characters starts: started at every letter, it would take the square of the
 * length of a long word, and an agent's text or git's can hold one.
 */
const ADDRESSES = [/(?<![a-z0-9+.-])[0-9+.-]*[a-z][a-z0-9+.-]*:\/\/\S+/gi, /(?<![a-z0-9+.-])[0-9+.-]*[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi];
/** What stands in that word in front of the scheme, which begins with a letter. */
const BEFORE_SCHEME = /^[0-9+.-]+/;
/** What a sentence puts behind an address. */
const AFTER_ADDRESS = /[.,:;'"`)\]}>]+$/;

/** What addressSecrets gives for a password that is hidden already. Hidden again, it would take ':' and '@' with it. */
const HIDDEN_PASSWORD = ':***@';

/** The secrets in the addresses that stand in a text. */
const inAddresses = (text: string): string[] => ADDRESSES
  .flatMap((pattern) => text.match(pattern) ?? [])
  .map((found) => found.replace(BEFORE_SCHEME, ''))
  .flatMap((found) => [found, found.replace(AFTER_ADDRESS, '')])
  .flatMap(addressSecrets)
  .filter((secret) => secret !== HIDDEN_PASSWORD);

/**
 * A text with the sign-ins, tokens and keys of the addresses in it hidden, and nothing else: a known secret is for the
 * caller, since the console also knows the keys of earlier jobs. Call it on the whole text, before any cut: after a cut
 * an address may have lost its scheme or its '@' and is no longer recognised.
 */
export const hideInAddresses = (text: string): string => redact(text, hiddenForms(inAddresses(text)));

/** A text as it may be printed, or sent to the server as the text of an error. */
export function hideForConsole(text: string): string {
  const known = [...values, ...[...sources].flatMap((read) => [...read()]), ...proxySecrets()];
  return redact(hideInAddresses(text), hiddenForms(known));
}

/** An error line on the console, with its secrets hidden. */
export const printError = (text: string): void => console.error(hideForConsole(text));
