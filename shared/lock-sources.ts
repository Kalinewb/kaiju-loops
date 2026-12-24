// Where the packages in a lock file come from, read from the lines a change adds to it. It is for a reviewer that cannot
// open files: the places are named so that a strange one stands out. Pure: no I/O.

export interface LockPlace {
  /** The scheme and host of an address, a short form such as `github:`, or `go module at` a host, maybe with its owner. */
  place: string;
  /** How many of the added lines name it. */
  lines: number;
  /** The first line that does, with passwords and tokens hidden. */
  first: string;
}

export const LOCK_LINE_MAX = 200;
export const LOCK_PLACES_MAX = 40;

const HIDDEN = '***';
/** A short form of an address on a well-known code host. */
const SHORT = /(?<![\w.+/-])(github|gitlab|bitbucket|gist):(?!\/\/)/gi;
/** The form `git@host:owner/repo`, which has no scheme. */
const SSH_SHORT = /(?<![\w.+/:@-])git@([\w.-]+):/gi;
/**
 * The same form with another sign-in name. It is told apart from a package and its version (`left-pad@npm:1.3.0`) by a
 * host with a dot whose last part begins with a letter, and by a path with a "/". The path is looked at only so far, so
 * that a very long line stays fast. The name may hold an apostrophe or a backtick.
 */
const SIGNED_SHORT = /(?<![\w.+%'`-])([\w.+%'`-]+)@((?:[\w-]+\.)+[a-z][\w-]*):(?=[^\s"'`<>\\/]{0,255}\/)/gi;
/** "://" written with percent signs, as yarn writes the address of a private registry. */
const ENCODED = /%3a%2f%2f/gi;
/** One character written with percent signs: an ASCII code, or the bytes of one character of UTF-8. */
const CODE = /%[0-7][\da-f]|%[cd][\da-f]%[89ab][\da-f]|%e[\da-f](?:%[89ab][\da-f]){2}|%f[0-7](?:%[89ab][\da-f]){3}/gi;
/** Where the host part of an encoded address ends. */
const ENCODED_PATH = /%2f|%3f|%23|[/?#]/gi;
/**
 * What follows an "@" in an encoded address, as far as it can be a host, which may be an IPv6 one in brackets. A host
 * name is looked at only so far.
 */
const ENCODED_HOST = /%5b|\[|(?:(?!%(?:2f|3f|23|3a|40))[^/?#:@,;)}|'`]){0,256}/iy;
/**
 * A line of go.sum or go.work.sum: module path, version, sum, with spaces or tabs between them. It has no scheme, so the
 * whole form is what tells it apart. A host with ":" or "@" in it is not a module's, and could hold a sign-in. Each part
 * ends where the next cannot begin, so that a very long line stays fast.
 */
const GO_SUM = /^([^\s/:@]+)(\/\S*)?[ \t]+v\S*[ \t]+h1:\S+\r?$/;
/** Code hosts where anybody can publish: there the host alone says too little about where a module comes from. */
const SHARED_HOSTS = new Set(['github.com', 'gitlab.com', 'bitbucket.org']);
/** The owner that begins a module path. One with ":" or "@" in it could hold a sign-in, and is not named. */
const OWNER = /^\/([^/:@]+)(?=\/|$)/;
/** A part of a query or fragment whose name says that its value opens something. */
const SECRET_NAME = /token|auth|key|secret|pass|pwd|sig|cred/i;
/** What may stand after a value without being part of it, such as the quote and comma that close an address. */
const CLOSING = `'\`,;:)}]|>`;
/** A quote that closes a text: punctuation or nothing follows it. One inside a name has more of the name after it. */
const CLOSING_QUOTE = /['`](?![\w%@/'`-])/;
/**
 * One "/", then an "@" with no dot between them, and what follows the "@". After a "/" an "@" may belong to a path, so
 * only this shape is taken for the end of a sign-in part.
 */
const SLASHED = /\/[^\s"<>\\?#./@]+@([^\s"'`<>\\/?#]{0,256})/y;
const HOST = /^(?:\[.*|\d{1,3}(?:\.\d{1,3}){3}|(?:[\w-]+\.)*[a-z][\w-]*)$/i;
/** After an "@" in a path: a version, a branch or a file name. */
const NOT_HOST = /^(?:v\d+|latest|next|main|master|head|beta|alpha|canary|nightly|stable|dev|develop|edge|release|trunk)$|\.(?:tgz|tar|gz|bz2|xz|zip|whl|jar|pom|gem|crate|egg|nupkg|deb|rpm|png|jpe?g|gif|svg|webp|[mc]?js|ts|css|json|txt|git)$/i;
/** A host of numbers only, which may be anywhere on the internet. */
const NUMBER_HOST = /^(?:0x[\da-f]*|\d+)$/i;
/** A character that no host name can hold. */
const NOT_IN_HOST = /[+=~!$*%]/;
/** Where the first part of an address ends: a quote, also as the code `decoded` writes for it, and for a space and the like. */
const FIRST_END = /['`]|%(?:0[9ad]|2[027]|3[ce]|5c|60)/i;
/** As far as a sign-in part without a ":" can go when it has quotes and more than one "/" in it. */
const UP_TO_SIGN = /[^\s"<>\\?#:]*/y;
/** What follows an "@", as far as it can be a host. */
const AFTER_SIGN = /[^\s"'`<>\\/?#]{0,256}/y;

/*
 * Left as they are, on purpose. Naming the right host comes first, so where form alone cannot tell a token from a path,
 * or a password from a port, the host part is named and the line stays. In an address written as it is:
 * - A sign-in part without ":" whose first part (up to the first "/", apostrophe or backtick) could be a host name, when
 *   it has a dot before the "/" (`ab.cd/ef@host`), two or more "/" (`ab/cd/ef@host`) or an apostrophe followed by
 *   punctuation (`made',up@host`). Internal hosts have names such as `nexus.lan2` or `build_1`.
 * - A sign-in part whose first part cannot be a host, when the "@" comes right after a "/" or after a dot that follows
 *   a "/", or when a "?", "#" or ":" stands before it: so are paths, queries and ports written.
 * - A password that begins with digits followed by "/", "?" or "#". It cannot be told from a port with a path, and
 *   `http://localhost:4873/@scope/x.tgz` is the common address of a private registry.
 * In an encoded address: a sign-in name with a dot before a ":" and digits, and a password that ends in "/". Neither can
 * be told from a port with a path.
 */

/** Whether what stands before the first "/" of an address is a host by its form, and so no start of a sign-in part. */
function isHost(name: string, scheme: string): boolean {
  // With a dot, a ":" or only numbers it is a host, and so is "localhost". An address of a file may have no host at all.
  return /[.:]/.test(name) || NUMBER_HOST.test(name) || name.toLowerCase() === 'localhost' || (!name && /file$/i.test(scheme));
}

/** Whether what follows an "@" is a host, and not a version or a file name in a path. */
const isAfterSign = (host: string) => HOST.test(host) && !NOT_HOST.test(host);

/** Whether the text that follows an "@" begins with such a host, maybe with a port and what closes an address. */
const beginsWithHost = (text: string) => isAfterSign(text.split(/[,;)}|]/)[0]!.replace(/:\d*$/, ''));

/** Whether the first part of an address is no host by its form. With a ":" it has a port or a password, read as such. */
function isNoHost(text: string): boolean {
  const first = text.split(FIRST_END, 1)[0]!;
  return !first.includes(':') && NOT_IN_HOST.test(first);
}

/**
 * Where the "@" stands that ends a sign-in name or token with one "/" in it, counted from the start of the address, or
 * -1. `first` is what stands before the "/". A token that cannot be told from a path is left as it is, see above. A path
 * with one "/" whose "@" is followed by a bare word or a domain looks like a token, and is hidden.
 */
function slashedSign(line: string, start: number, first: string, scheme: string): number {
  // Quotes at the end are not part of a host. Counted from the end, as in `hideValues`.
  let end = first.length;
  while (end > 0 && `'\``.includes(first[end - 1]!)) end -= 1;
  const name = first.slice(0, end);
  if (isHost(name, scheme)) return -1;
  SLASHED.lastIndex = start + first.length;
  const found = SLASHED.exec(line);
  if (!found) return -1;
  return beginsWithHost(found[1]!) ? first.length + found[0].indexOf('@') : -1;
}

/**
 * Where the "@" stands that ends a sign-in part whose first part is no host, counted from the start of the address, or
 * -1. Such a part may have a dot before its "/", more than one "/", or an apostrophe followed by punctuation. As for any
 * sign-in part, it is the last "@" before the first "/", or else, as in `SLASHED`, one after it with no dot between
 * them and no "/" right before the "@".
 */
function noHostSign(line: string, start: number): number {
  UP_TO_SIGN.lastIndex = start;
  const part = UP_TO_SIGN.exec(line)![0];
  const slash = part.indexOf('/');
  let sign = part.slice(0, slash < 0 ? part.length : slash).lastIndexOf('@');
  if (sign < 0 && slash >= 0) {
    sign = part.indexOf('@', slash);
    if (part[sign - 1] === '/' || part.slice(slash, sign).includes('.')) return -1;
  }
  if (sign < 0) return -1;
  AFTER_SIGN.lastIndex = start + sign + 1;
  return beginsWithHost(AFTER_SIGN.exec(line)![0]) ? sign : -1;
}

/**
 * The line with every secret value of a query or fragment replaced. A value may hold an apostrophe. A quote with only
 * punctuation after it closes the address, and stays visible.
 */
function hideValues(line: string): string {
  const value = /[^&#\s"]*/y;
  let out = '';
  let copied = 0;
  // Only the name is matched here, so that the value of another name hides no secret name from the search.
  for (const m of line.matchAll(/[?&#]([^=&#?\s"']+)=/g)) {
    if (m.index < copied || !SECRET_NAME.test(m[1]!)) continue;
    const from = m.index + m[0].length;
    value.lastIndex = from;
    const found = value.exec(line)![0];
    // Counted from the end: a pattern for this is slow on a very long run of quotes.
    let end = found.length;
    while (end > 0 && CLOSING.includes(found[end - 1]!)) end -= 1;
    if (!end) continue;
    const quote = found.slice(end).search(/['`]/);
    out += line.slice(copied, from) + HIDDEN;
    copied = from + (quote < 0 ? found.length : end + quote);
  }
  return out + line.slice(copied);
}

/** JSON may write any character as an escape; an address written that way is still the same address. */
const unescaped = (line: string) => line.replace(/\\u00([0-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))).replace(/\\\//g, '/');

/** A text with each code decoded on its own, so that one which cannot be decoded hides nothing else. */
const decodedCodes = (text: string) => text.replace(CODE, (code) => {
  try {
    return decodeURIComponent(code);
  } catch {
    return code;
  }
});

/**
 * Where the "%40" or "@" stands that ends a sign-in part with a "/", "?" or "#" in it, in an encoded address whose host
 * part begins at `from`, or -1. It is read before decoding, so that `me%3A12%2Fx%40host` is not taken for the port 12 and
 * a path. An "@" right after a "/" begins a name in a path, such as `/@scope`, and ends nothing.
 */
function encodedSign(address: string, from: number, scheme: string): number {
  ENCODED_PATH.lastIndex = from;
  const path = ENCODED_PATH.exec(address)?.index;
  if (path === undefined) return -1;
  const first = decodedCodes(address.slice(from, path));
  // With an "@" the sign-in part has already ended.
  if (first.includes('@') || isHost(first.replace(/:\d*$/, ''), scheme)) return -1;
  const sign = /%40|@/g;
  sign.lastIndex = path;
  for (let m = sign.exec(address); m; m = sign.exec(address)) {
    if (/(?:%2f|\/)$/i.test(address.slice(m.index - 3, m.index))) continue;
    ENCODED_HOST.lastIndex = m.index + m[0].length;
    if (isAfterSign(decodedCodes(ENCODED_HOST.exec(address)![0]))) return m.index;
  }
  return -1;
}

/**
 * The line with each encoded address decoded, from its scheme to its end. What would end an address early, or start a new
 * line, stays encoded, so that all of a sign-in part is still found. A code that cannot be decoded stays as it is.
 */
function decoded(line: string): string {
  const hard = /[\s"<>\\&#]/g;
  const end = /[\s"'`<>\\&#]/g;
  let out = '';
  let copied = 0;
  // The last stretch looked at, and its last "@": many addresses in one long word are not each read to its end.
  let hardAt = -1;
  let signAt = -1;
  for (const m of line.matchAll(ENCODED)) {
    if (m.index < copied) continue;
    const scheme = /[a-z][a-z0-9+.-]*$/i.exec(line.slice(Math.max(0, m.index - 40), m.index))?.[0];
    if (!scheme) continue;
    const start = m.index - scheme.length;
    if (m.index >= hardAt) {
      hard.lastIndex = m.index;
      hardAt = hard.exec(line)?.index ?? line.length;
      const span = line.slice(m.index, hardAt);
      const last = Math.max(span.lastIndexOf('%40'), span.lastIndexOf('@'));
      signAt = last < 0 ? -1 : m.index + last;
    }
    // encodeURIComponent leaves an apostrophe as it is, so one before the last "@" may belong to a password and does not
    // end the address. Where two texts are joined with no space, this hides more than it needs to, never less.
    end.lastIndex = Math.max(m.index, signAt);
    const stop = end.exec(line)?.index ?? line.length;
    let text = line.slice(start, stop);
    const from = scheme.length + m[0].length;
    const sign = encodedSign(text, from, scheme);
    if (sign >= 0) text = text.slice(0, from) + HIDDEN + text.slice(sign);
    const plain = decodedCodes(text);
    const rest = plain.slice(scheme.length + '://'.length);
    // A "%" that begins no code, in what can only be a host: there is no host to name, so the text stays as written.
    if (/[/?#@]/.test(rest) || !/%(?![\da-f]{2})/i.test(rest)) {
      text = plain.replace(/[\s\p{Cc}"'`<>\\]/gu, (c) => (c === "'" ? '%27' : encodeURIComponent(c)));
    }
    out += line.slice(copied, start) + text;
    copied = stop;
  }
  return out + line.slice(copied);
}

/**
 * The host that begins a text, without what may close it, and no longer than a place can show. It is cut by a loop and
 * before anything copies it, so that a very long line stays fast.
 */
function hostOf(text: string): string {
  const host = text.split(/[,;)}|]/, 1)[0]!;
  let end = host.length;
  while (end > 0 && host[end - 1] === ':') end -= 1;
  return host.slice(0, Math.min(end, LOCK_LINE_MAX)).toLowerCase();
}

/** The Go module place a line of go.sum names: the host, and on a shared code host the owner too. */
function goPlace(line: string): string | null {
  const found = GO_SUM.exec(line);
  if (!found) return null;
  const host = found[1]!.toLowerCase();
  const owner = SHARED_HOSTS.has(host) ? OWNER.exec(found[2] ?? '')?.[1] : undefined;
  return `go module at ${owner ? `${host}/${owner.toLowerCase()}` : host}`;
}

/** The places a line names, and the line with the sign-in part of each one, and every secret value, replaced. */
function addresses(line: string): { places: string[]; shown: string } {
  const places: string[] = [];
  const authority = /[^\s"'`<>\\/?#]*/y;
  // Goes past an apostrophe and a backtick, which a password may hold.
  const word = /[^\s"<>\\]*/y;
  // Goes past a quote too, and ends where a path, query or fragment begins.
  const beforePath = /[^\s"<>\\/?#]*/y;
  // The last word looked at, and its last "@": many addresses in one long word are not each read to its end.
  let wordEnd = -1;
  let lastAt = -1;
  // The host after the last far "@": many addresses reach the same one.
  let farAt = -1;
  let farHost = '';
  const at = (re: RegExp, from: number) => { re.lastIndex = from; return re.exec(line)![0]; };
  let shown = '';
  let copied = 0;
  for (let i = line.indexOf('://'); i >= 0; i = line.indexOf('://', i + 3)) {
    // Looked for backwards from each "://": a pattern that starts at the scheme is slow on a very long line.
    const scheme = /[a-z][a-z0-9+.-]*$/i.exec(line.slice(Math.max(0, i - 40), i))?.[0];
    if (!scheme) continue;
    const start = i + 3;
    const auth = at(authority, start);
    let sign = auth.lastIndexOf('@');
    // Where the "@" stands that ends a sign-in part which goes on past the host part.
    let past = -1;
    // A password with a "/", "#", apostrophe or backtick in it ends the host part too early: what looks like a port is not
    // a number.
    const next = line.slice(start + auth.length, start + auth.length + 2);
    // Only what follows the last "]" is looked at for a port: one pattern for both is slow on a very long run of ":".
    if (sign < 0 && (/:(?!\d*(?:$|[,;)}|]))/.test(auth.slice(auth.lastIndexOf(']') + 1)) || (/:\d*$/.test(auth) && /^['`][^\s,;)}\]|"<>\\]/.test(next)))) {
      if (start >= wordEnd) {
        const whole = at(word, start);
        wordEnd = start + whole.length;
        lastAt = start + whole.lastIndexOf('@');
      }
      past = lastAt - start;
    } else {
      // A name or token without such a ":" may hold an apostrophe, a backtick or a "/". This needs no memory of the last
      // stretch: it ends at the next "/", and each "://" holds one.
      let name = at(beforePath, start);
      // Looked for with the character that follows, so that the quote in `made'/up` closes nothing.
      const closed = line.slice(start, start + name.length + 1).search(CLOSING_QUOTE);
      if (closed >= 0) name = name.slice(0, closed);
      past = name.lastIndexOf('@');
      if (past < 0) past = slashedSign(line, start, name, scheme);
      if (past < 0 && isNoHost(auth)) past = noHostSign(line, start);
    }
    const further = past > sign;
    if (further) sign = past;
    // The sign-in part is not copied to compare it: many addresses can reach the same far "@".
    const safe = sign < 0 ? '' : `${sign === 3 && line.startsWith('git', start) ? 'git' : HIDDEN}@`;
    if (further && farAt !== start + sign) {
      farAt = start + sign;
      farHost = hostOf(at(authority, farAt + 1));
    }
    places.push(`${scheme.toLowerCase()}://${safe}${further ? farHost : hostOf(auth.slice(sign + 1))}`);
    if (sign >= 0 && start >= copied) {
      shown += line.slice(copied, start) + safe;
      copied = start + sign + 1;
    }
  }
  shown += line.slice(copied);
  // Read after the sign-in parts of the addresses are hidden, so that no piece of a password is taken for a name.
  shown = shown.replace(SIGNED_SHORT, (all, run: string, host: string, from: number, whole: string) => {
    // Quotes in front of the name open a text, and stay.
    const quotes = /^['`]*/.exec(run)![0];
    const name = run.slice(quotes.length);
    // After "/", ":" or "@" it is part of something else, unless a quote stands between.
    if (!name || name.toLowerCase() === 'git' || (!/['`]/.test(run) && /[/:@]/.test(whole[from - 1] ?? ''))) return all;
    places.push(`${HIDDEN}@${host.toLowerCase()}:`);
    return `${quotes}${HIDDEN}@${host}:`;
  });
  shown = hideValues(shown);
  for (const m of line.matchAll(SHORT)) places.push(`${m[1]!.toLowerCase()}:`);
  for (const m of line.matchAll(SSH_SHORT)) places.push(`git@${m[1]!.toLowerCase()}:`);
  const go = goPlace(line);
  if (go) places.push(go);
  return { places, shown };
}

/**
 * Each place the added lines get packages from, once, those named by the fewest lines first. `leftOut` is how many more
 * there are than are listed.
 */
export function lockSources(added: Iterable<string>): { places: LockPlace[]; leftOut: number } {
  const found = new Map<string, LockPlace>();
  for (const line of added) {
    const { places, shown } = addresses(decoded(unescaped(line)));
    for (const name of new Set(places.map((p) => p.slice(0, LOCK_LINE_MAX)))) {
      const known = found.get(name);
      if (known) known.lines += 1;
      else found.set(name, { place: name, lines: 1, first: shown.trim().slice(0, LOCK_LINE_MAX) });
    }
  }
  const all = [...found.values()].sort((a, b) => a.lines - b.lines);
  return { places: all.slice(0, LOCK_PLACES_MAX), leftOut: Math.max(0, all.length - LOCK_PLACES_MAX) };
}
