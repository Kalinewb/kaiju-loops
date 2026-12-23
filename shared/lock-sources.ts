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
 * A line of go.sum or go.work.sum: module path, version, sum. It has no scheme, so the whole form is what tells it apart.
 * A host with ":" or "@" in it is not a module's, and could hold a sign-in.
 */
const GO_SUM = /^([^\s/:@]+)(?:\/\S*)? v\S* h1:\S+\r?$/;
/** A part of a query or fragment whose name says that its value opens something. */
const SECRET_NAME = /token|auth|key|secret|pass|pwd|sig|cred/i;

/** JSON may write any character as an escape; an address written that way is still the same address. */
const unescaped = (line: string) => line.replace(/\\u00([0-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))).replace(/\\\//g, '/');

/** The places a line names, and the line with the sign-in part of each one, and every secret value, replaced. */
function addresses(line: string): { places: string[]; shown: string } {
  const places: string[] = [];
  const authority = /[^\s"'`<>\\/?#]*/y;
  const word = /[^\s"'`<>\\]*/y;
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
    // A password with a "/" or "#" in it ends the host part too early: what looks like a port is not a number.
    if (sign < 0 && /:(?!\d*(?:$|[,;)}|]))[^\]]*$/.test(auth)) {
      const whole = at(word, start);
      if (whole.includes('@')) { sign = whole.lastIndexOf('@'); auth = whole.slice(0, sign + 1) + at(authority, start + sign + 1); }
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
    const { places, shown } = addresses(unescaped(line));
    for (const name of new Set(places.map((p) => p.slice(0, LOCK_LINE_MAX)))) {
      const known = found.get(name);
      if (known) known.lines += 1;
      else found.set(name, { place: name, lines: 1, first: shown.trim().slice(0, LOCK_LINE_MAX) });
    }
  }
  const all = [...found.values()].sort((a, b) => a.lines - b.lines);
  return { places: all.slice(0, LOCK_PLACES_MAX), leftOut: Math.max(0, all.length - LOCK_PLACES_MAX) };
}
