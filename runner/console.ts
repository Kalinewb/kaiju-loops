// What the runner prints to its console ends up in the machine's journal, which is a log too: an error text can carry an
// address with a sign-in, the runner's token or a provider key. Every such line goes through here, and so do the error
// text of a broken job and of a failed provider check before they are sent to the server.
import { addressSecrets, hiddenForms, proxySecrets, redact } from './hide-secrets.ts';

// Kept for as long as the process runs: a report of an ended job can still wait to be sent, and fail with its key in it.
const values = new Set<string>();
const sources = new Set<() => Iterable<string>>();

/** Hides this from every console line from now on: a secret, or a function that reads this machine's secrets each time. */
export function hideOnConsole(secret: string | (() => Iterable<string>)): void {
  if (typeof secret === 'string') values.add(secret);
  else sources.add(secret);
}

/** Up to the next space, so that a password may hold a quote; and up to the next quote, for an address that stands in quotes. */
const ADDRESSES = [/[a-z][a-z0-9+.-]*:\/\/\S+/gi, /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi];
/** What a sentence puts behind an address. */
const AFTER_ADDRESS = /[.,:;'"`)\]}>]+$/;

/** The secrets in the addresses that stand in a text. */
const inAddresses = (text: string): string[] => ADDRESSES
  .flatMap((pattern) => text.match(pattern) ?? [])
  .flatMap((found) => [found, found.replace(AFTER_ADDRESS, '')])
  .flatMap(addressSecrets);

/** A text as it may be printed, or sent to the server as the text of an error. */
export function hideForConsole(text: string): string {
  const known = [...values, ...[...sources].flatMap((read) => [...read()]), ...proxySecrets()];
  return redact(text, hiddenForms([...known, ...inAddresses(text)]));
}

/** An error line on the console, with its secrets hidden. */
export const printError = (text: string): void => console.error(hideForConsole(text));
