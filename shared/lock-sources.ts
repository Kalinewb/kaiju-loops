// Where the packages in a lock file come from, read from the lines a change adds to it. It is for a reviewer that cannot
// open files: the places are named so that a strange one stands out. Pure: no I/O.

export interface LockPlace {
  /** The scheme and host of an address, a short form such as `github:`, or `go module at host`. */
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
 * that a very long line stays fast.
 */
const SIGNED_SHORT = /(?<![\w.+%/:@-])([\w.+%-]+)@((?:[\w-]+\.)+[a-z][\w-]*):(?=[^\s"'`<>\\/]{0,255}\/)/gi;
/** "://" written with percent signs, as yarn writes the address of a private registry. */
const ENCODED = /%3a%2f%2f/gi;
/**
 * A line of go.sum or go.work.sum: module path, version, sum. It has no scheme, so the whole form is what tells it apart.
 * A host with ":" or "@" in it is not a module's, and could hold a sign-in.
 */
const GO_SUM = /^([^\s/:@]+)(?:\/\S*)? v\S* h1:\S+\r?$/;
/** A part of a query or fragment whose name says that its value opens something. */
const SECRET_NAME = /token|auth|key|secret|pass|pwd|sig|cred/i;

/** JSON may write any character as an escape; an address written that way is still the same address. */
const unescaped = (line: string) => line.replace(/\\u00([0-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))).replace(/\\\//g, '/');

/**
 * The line with each encoded address decoded, from its scheme to its end. What would end an address early, or start a new
 * line, stays encoded, so that all of a sign-in part is still found. A text that cannot be decoded stays as it is.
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
    try {
      text = decodeURIComponent(text).replace(/[\s\p{Cc}"'`<>\\]/gu, (c) => (c === "'" ? '%27' : encodeURIComponent(c)));
    } catch { /* A broken code: shown as written. */ }
    out += line.slice(copied, start) + text;
    copied = stop;
  }
  return out + line.slice(copied);
}

/** The places a line names, and the line with the sign-in part of each one, and every secret value, replaced. */
function addresses(line: string): { places: string[]; shown: string } {
  const places: string[] = [];
  const authority = /[^\s"'`<>\\/?#]*/y;
  // Goes past an apostrophe and a backtick, which a password may hold.
  const word = /[^\s"<>\\]*/y;
  // The last word looked at, and its last "@": many addresses in one long word are not each read to its end.
  let wordEnd = -1;
  let lastAt = -1;
  const at = (re: RegExp, from: number) => { re.lastIndex = from; return re.exec(line)![0]; };
  let shown = '';
  let copied = 0;
  for (let i = line.indexOf('://'); i >= 0; i = line.indexOf('://', i + 3)) {
    // Looked for backwards from each "://": a pattern that starts at the scheme is slow on a very long line.
    const scheme = /[a-z][a-z0-9+.-]*$/i.exec(line.slice(Math.max(0, i - 40), i))?.[0];
    if (!scheme) continue;
    const start = i + 3;
    let auth = at(authority, start);
    let sign = auth.lastIndexOf('@');
    // A password with a "/", "#", apostrophe or backtick in it ends the host part too early: what looks like a port is not
    // a number. Not covered, on purpose: a password that begins with digits followed by "/", "?" or "#". It cannot be told
    // from a port with a path, and `http://localhost:4873/@scope/x.tgz` is the common address of a private registry.
    const next = line.slice(start + auth.length, start + auth.length + 2);
    if (sign < 0 && (/:(?!\d*(?:$|[,;)}|]))[^\]]*$/.test(auth) || (/:\d*$/.test(auth) && /^['`][^\s,;)}\]|"<>\\]/.test(next)))) {
      if (start >= wordEnd) {
        const whole = at(word, start);
        wordEnd = start + whole.length;
        lastAt = start + whole.lastIndexOf('@');
      }
      if (lastAt >= start) { sign = lastAt - start; auth = line.slice(start, lastAt + 1) + at(authority, lastAt + 1); }
    }
    const user = sign < 0 ? '' : auth.slice(0, sign);
    const safe = sign < 0 ? '' : `${user === 'git' ? user : HIDDEN}@`;
    const host = auth.slice(sign + 1).split(/[,;)}|]/)[0]!.replace(/:+$/, '');
    places.push(`${scheme.toLowerCase()}://${safe}${host.toLowerCase()}`);
    if (sign >= 0 && start >= copied) {
      shown += line.slice(copied, start) + safe;
      copied = start + sign + 1;
    }
  }
  shown += line.slice(copied);
  // Read after the sign-in parts of the addresses are hidden, so that no piece of a password is taken for a name.
  shown = shown.replace(SIGNED_SHORT, (all, name: string, host: string) => {
    if (name.toLowerCase() === 'git') return all;
    places.push(`${HIDDEN}@${host.toLowerCase()}:`);
    return `${HIDDEN}@${host}:`;
  });
  shown = shown.replace(/([?&#])([^=&#?\s"']+)=([^&#\s"']+)/g, (all, mark: string, name: string) => (SECRET_NAME.test(name) ? `${mark}${name}=${HIDDEN}` : all));
  for (const m of line.matchAll(SHORT)) places.push(`${m[1]!.toLowerCase()}:`);
  for (const m of line.matchAll(SSH_SHORT)) places.push(`git@${m[1]!.toLowerCase()}:`);
  const go = GO_SUM.exec(line)?.[1];
  if (go) places.push(`go module at ${go.toLowerCase()}`);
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
