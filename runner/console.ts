// What the runner prints to its console ends up in the machine's journal, which is a log too: an error text can carry an
// address with a sign-in, the runner's token or a provider key. Every such line goes through here, and so do the error
// text of a broken job and of a failed provider check before they are sent to the server. The details of a result, which
// can quote git or an agent, have the sign-ins in their addresses hidden with hideInAddresses, and so do what a project's
// commands print and each piece of a job's log.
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
/** What a sentence puts behind an address. Searched only from where a run of these starts, or a long run takes its square. */
const AFTER_ADDRESS = /(?<![.,:;'"`)\]}>])[.,:;'"`)\]}>]+$/;
/** With more '@' than this behind its '://', a word is not taken apart: each '@' is tried with a copy of the rest. */
const MOST_AT = 50;

/** What addressSecrets gives for a password that is hidden already. Hidden again, it would take ':' and '@' with it. */
const HIDDEN_PASSWORD = ':***@';

/** The secrets of one address. With too many '@' to try each, all that stands between '://' and the last one is one. */
function secretsOf(address: string): string[] {
  const rest = address.slice(address.indexOf('://') + 3);
  return rest.split('@').length - 1 > MOST_AT ? [rest.slice(0, rest.lastIndexOf('@'))] : addressSecrets(address);
}

/** The secrets in the addresses that stand in a text. */
const inAddresses = (text: string): string[] => ADDRESSES
  .flatMap((pattern) => text.match(pattern) ?? [])
  .map((found) => found.replace(BEFORE_SCHEME, ''))
  .flatMap((found) => [found, found.replace(AFTER_ADDRESS, '')])
  .flatMap(secretsOf);

/**
 * How git names a host it cannot look up, for a git:// address: name:password@host (port 9418), with no scheme. git says
 * it in the computer's language, so no word is looked for: only the host, then in brackets one word and the port.
 */
const LOOKUP = /@([^\s@/"“”(（]*)["“”]?[ \t]*[(（][\p{L}\p{M}]+[ \t](\d{1,5})[)）]/gu;
/** The port git takes when the address names none, which is what it says when a password stands in front of the host. */
const GIT_PORT = '9418';
/** How far in front of the '@' a sign-in is looked for. git's own messages are no longer than this. */
export const LOOKUP_REACH = 4096;
/** A name and its ':' at the start of a word, with something right behind: 'fatal: ' is not one. */
const NAME_COLON = /(?<![^\s"'“”„«»‘’])[^\s:"'“”„«»‘’]*:(?=\S)/g;
/** The same for a time of day, such as '10:' or '[10:'. */
const TIME = /^[[(]*\d+:$/;

/** Half of a character pair cannot be encoded; the text is then left as it is. */
const encoded = (text: string): string => {
  try { return encodeURIComponent(text); } catch { return text; }
};

/** The secrets of one sign-in that stands without its scheme, as it was printed: decoded, so it may hold spaces or '@'. */
function signInSecrets(signIn: string): string[] {
  const colon = signIn.indexOf(':');
  const spelled = colon < 0 ? encoded(signIn) : `${encoded(signIn.slice(0, colon))}:${encoded(signIn.slice(colon + 1))}`;
  return addressSecrets(`git://${spelled}@host`);
}

/**
 * Whether a line that is not finished can still become git's lookup message: it holds a name and ':' with something right
 * behind it. A password may hold spaces, so such a line must not be sent in parts before its '@' has arrived.
 */
export const mayBecomeLookup = (line: string): boolean => line.search(NAME_COLON) >= 0;

/**
 * git's lookup messages in a text, in their order and never over one another: where each begins, with its sign-in, and
 * ends, behind its port, and what in it was taken as a sign-in. A password with a '/' is not found: git cuts the host
 * there and quotes only the start of the password, with no '@' behind it.
 */
export function lookupMessages(text: string): { start: number; end: number; signIns: string[] }[] {
  const messages: { start: number; end: number; signIns: string[] }[] = [];
  let from = 0;
  for (const found of text.matchAll(LOOKUP)) {
    // git's host and sign-in hold no '/' and no new line. Never back into the message before, so the search stays fast.
    const before = text.slice(Math.max(from, found.index - LOOKUP_REACH), found.index).split(/[\n/]/).at(-1)!;
    from = found.index + found[0].length;
    const [, host, port] = found;
    // A name alone, which is hidden only when it is a token. git says it with any port.
    const word = before.split(/[\s"'“”„«»‘’]/).at(-1)!;
    const signIns = word && !word.includes(':') ? [word] : [];
    const names = [...before.matchAll(NAME_COLON)];
    // With another port this is not git's message about a password, unless the host is an IPv6 address.
    if (names.length && (port === GIT_PORT || /:.*:/.test(host!))) {
      // A password may hold what looks like another name, and a time may stand in front: the first and the last are taken.
      const first = names.find((name) => !TIME.test(name[0])) ?? names[0]!;
      for (const name of new Set([first, names.at(-1)!])) signIns.push(before.slice(name.index));
    }
    // Each sign-in ends at the '@', so the longest one says where the message begins.
    const longest = signIns.reduce((n, signIn) => Math.max(n, signIn.length), 0);
    if (longest) messages.push({ start: found.index - longest, end: from, signIns });
  }
  return messages;
}

/** The secrets in git's lookup messages. */
const inLookups = (text: string): string[] => lookupMessages(text).flatMap((message) => message.signIns).flatMap(signInSecrets);

/**
 * A text with the sign-ins, tokens and keys of the addresses in it hidden, and nothing else: a known secret is for the
 * caller, since the console also knows the keys of earlier jobs. Call it on the whole text, before any cut: after a cut
 * an address may have lost its scheme or its '@' and is no longer recognised.
 */
export const hideInAddresses = (text: string): string =>
  redact(text, hiddenForms([...inAddresses(text), ...inLookups(text)].filter((secret) => secret !== HIDDEN_PASSWORD)));

/** A text as it may be printed, or sent to the server as the text of an error. */
export function hideForConsole(text: string): string {
  const known = [...values, ...[...sources].flatMap((read) => [...read()]), ...proxySecrets()];
  return redact(hideInAddresses(text), hiddenForms(known));
}

/** An error line on the console, with its secrets hidden. */
export const printError = (text: string): void => console.error(hideForConsole(text));
