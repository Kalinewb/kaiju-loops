// Finding secrets and hiding them: in logs, error messages, results and addresses. redact and redactDeep for a whole
// text or value, makeLogHider for text that arrives in pieces, addressSecrets and proxySecrets for what an address holds.
// It starts no programs and imports nothing from runner/process.ts, which does, so it can be read and reviewed on its own.

/** A secret shorter than this is not hidden: it can be a piece of any word. */
const SHORTEST_SECRET = 4;

/** A stretch of a text that is hidden as one. `marked`: its '***' has been sent already. */
interface Range { start: number; end: number; marked?: boolean }

/**
 * Where the secrets stand in a text, in order, with stretches that overlap merged into one (also a secret that overlaps
 * itself, such as 'abcabc' in 'abcabcabc'). Stretches that only stand next to each other stay two. The first `marked`
 * characters are part of a stretch that already has its '***', and what overlaps them joins it.
 */
function secretRanges(text: string, secrets: readonly string[], marked = 0): Range[] {
  const found: Range[] = marked ? [{ start: 0, end: marked, marked: true }] : [];
  for (const s of secrets) {
    for (let at = text.indexOf(s); at >= 0; at = text.indexOf(s, at + 1)) found.push({ start: at, end: at + s.length });
  }
  // A marked stretch starts at 0 and is first in the list, and the sort keeps it first among those that start there.
  found.sort((a, b) => a.start - b.start);
  const merged: Range[] = [];
  for (const r of found) {
    const last = merged.at(-1);
    if (last && r.start < last.end) last.end = Math.max(last.end, r.end);
    else merged.push(r);
  }
  return merged;
}

/**
 * The first `upTo` characters of a text with its secrets hidden. A stretch that begins before `upTo` and ends after it
 * is hidden whole; `marked` says how many characters after `upTo` its '***' stands for.
 */
function hideUpTo(text: string, ranges: Range[], upTo: number): { out: string; marked: number } {
  let out = '', done = 0;
  for (const r of ranges) {
    if (!r.marked && r.start >= upTo) break;
    if (!r.marked) out += `${text.slice(done, r.start)}***`;
    done = r.end;
  }
  return { out: out + text.slice(done, upTo), marked: Math.max(0, done - upTo) };
}

/**
 * Text with every secret value replaced, for logs and error messages. Secrets that overlap are hidden as one '***',
 * whatever order they are given in.
 */
export function redact(text: string, secrets: Iterable<string>): string {
  const list = [...secrets].filter((s) => s.length >= SHORTEST_SECRET);
  return hideUpTo(text, secretRanges(text, list), text.length).out;
}

/**
 * The texts to hide for these secrets: each as it is and as it stands inside a JSON text (a log line can be raw JSON),
 * the longest first.
 */
export const hiddenForms = (secrets: Iterable<string>): string[] =>
  [...new Set([...secrets].flatMap((s) => [s, JSON.stringify(s).slice(1, -1)]))].sort((a, b) => b.length - a.length);

/**
 * From this length a secret is taken for a real password, not an ordinary word. A shorter password is hidden only inside
 * the address it came in, a shorter value in a query or fragment that is named as a key is not hidden at all, and
 * longSecrets leaves it out.
 */
const SHORT_PASSWORD = 8;

/**
 * The secrets that are hidden also where an ordinary word must stay as it is, such as in the names of fields and the paths
 * of changed files: those of SHORT_PASSWORD or more characters. A shorter one, such as the placeholder word a local AI
 * server takes as its key, can be a part of either.
 */
export const longSecrets = (secrets: Iterable<string>): string[] => [...secrets].filter((s) => s.length >= SHORT_PASSWORD);

/**
 * A sign-in name, or a value in a query or fragment, with at least this many characters and a digit is a secret itself:
 * a token or a key. Those are long and random, user names and ordinary values are short words.
 */
const SHORTEST_TOKEN_NAME = 20;

/** The rule above, asked of the decoded text. */
const isToken = (decoded: string): boolean => decoded.length >= SHORTEST_TOKEN_NAME && /\d/.test(decoded);

/** A name, such as one in a query, names a key when its last word is one of these, in any case. */
const KEY_WORDS = new Set(['key', 'apikey', 'token', 'secret', 'password', 'passwd', 'pwd', 'sig', 'signature']);

/** The words of a name are parted by '-', '_', '.' and where a small letter is followed by a capital. */
const namesKey = (name: string): boolean =>
  KEY_WORDS.has(percentDecoded(name).split(/[-_.]|(?<=[a-z])(?=[A-Z])/).at(-1)!.toLowerCase());

/**
 * Asked of a decoded piece of a path, a fragment or a query part without '=': does it hold a run of SHORTEST_TOKEN_NAME
 * or more letters, digits and '_', with a letter and a digit in it? A '-' or a '.' ends a run, so a model's name with a
 * date or a version and a UUID stay readable.
 */
const holdsToken = (decoded: string): boolean => (decoded.match(/\w+/g) ?? [])
  .some((run) => run.length >= SHORTEST_TOKEN_NAME && /[a-z]/i.test(run) && /\d/.test(run));

/**
 * Keys often begin like this, and names of models and versions do not. So a token that does is taken for a key also when
 * '-' cuts it into runs too short for holdsToken.
 */
const KEY_BEGINNINGS = ['sk-', 'sk_', 'key-', 'key_'];

/** Asked of the same decoded texts as holdsToken: a run that looks like a key, or a token that begins like one. */
const looksLikeKey = (decoded: string): boolean => holdsToken(decoded)
  || (isToken(decoded) && KEY_BEGINNINGS.some((start) => decoded.toLowerCase().startsWith(start)));

const percentDecoded = (text: string): string => {
  try { return decodeURIComponent(text); } catch { return text; }
};
/** Half of a character pair cannot be encoded; the text is then left as it is. */
const percentEncoded = (text: string): string => {
  try { return encodeURIComponent(text); } catch { return text; }
};
/** A text from an address as it is written, decoded and percent-encoded. */
const spellings = (written: string): string[] => {
  const decoded = percentDecoded(written);
  return [written, decoded, percentEncoded(decoded)];
};

/**
 * The texts to hide for an address such as a proxy's, name:password@host:3128, with or without http:// in front. For
 * the sign-in: the password as it is written, decoded and percent-encoded, and the base64 of name:password as a
 * Proxy-Authorization header carries it. The sign-in name is hidden only when it is a token (see SHORTEST_TOKEN_NAME),
 * and the host never. An address that holds nothing named here gives nothing, and nothing is ever thrown.
 *
 * The query is what stands between the first '?' and a following '#', the fragment what follows the first '#'. Both are
 * split at '&' and each part is judged by the same rule: the name is what stands before the first '=' of a part, the
 * value what follows it. A value is hidden when it is a token, or when its name names a key (see KEY_WORDS) and it has
 * SHORT_PASSWORD or more characters; a shorter one can be a word that results hold too. The name stays readable.
 *
 * Only in an address written with '://': a part without '=' is hidden whole when it looks like a key (see looksLikeKey),
 * and so is a part whose name does, with that name on its own; a value that is a secret by the rule above stays one. A
 * piece of the path between two '/' is hidden when it looks like a key, or when it is a token and the last piece before
 * it that is not empty names a key, such as a UUID after '/key/' or '/key//'.
 *
 * Also only there, the fragment can hold routes. A part of it with a '?' is cut at the first one: what stands before is a
 * route, and what follows is judged as a query part is. A route is split at '/' and its pieces are judged as those of
 * the path are, also when the part is hidden whole, so that a key in it is hidden on its own too. A part without '=' is
 * split at '/' as a whole as well, a '?' and what follows it included.
 *
 * Also only there, the query and the fragment are split once more, at '/', '?', '&', '#' and '=', and each of these pieces
 * is judged as one of the path is. In http, https, ws, wss and ftp a '\\' ends a piece too, there and in the path; in
 * other schemes it parts nothing. These finer pieces only add texts to what the splits above give.
 *
 * A percent-encoded separator parts pieces too, so that a UUID in '%2Fkey%2F<uuid>' is found: '%2F' in the path and in a
 * route, also '%3F', '%26', '%23' and '%3D' in the query and the fragment, and '%5C' where a '\\' ends a piece. All the
 * pieces, with each encoded one parted this way, are judged once more by the same rule, in their order. So the last
 * piece before an encoded text counts as the one before its first inner piece. This, too, only adds texts.
 *
 * All these are hidden as written, decoded and percent-encoded, and their length is counted decoded.
 *
 * An address that cannot be read, such as one with a '/', '\\', '?' or '#' in a password that is not percent-encoded,
 * is still taken apart, because some tools accept it. At each '@' where what follows can be read as an address, what
 * stands before it is taken as the sign-in: the name up to the first ':', the password after it. The password may hold
 * an '@' and so may the path, so every '@' that fits counts. That can hide more than the password: with an '@' in the
 * path, the whole text from the password to that '@', host included.
 *
 * An address that can be read is taken apart the same way when its port is empty and such an '@' comes later:
 * name:#password@host can be read as the host 'name' and a fragment, so a password that begins with '/', '?', '#' or
 * (in http and the like) '\\' would be missed. So is one with no '@' before its path and a port of digits, when what
 * follows a later '@' is a host that has a port of digits too: name:123/password@host:3128 can be read as the host
 * 'name' with the port 123. Without a port there, an '@' is an ordinary part of a path and nothing is hidden.
 *
 * Where an address is taken apart, what stands before its first '@' is also tried as a name alone, when it holds no
 * ':'. That finds a token in an address whose port is not one, such as token@host:notaport.
 *
 * A password shorter than 8 characters is hidden only where it stands between ':' and '@', and in the base64 text. It
 * can be a word such as 'test' or 'done', which results hold as fixed words, so hiding it everywhere would damage them.
 * For one character ':x@' is too short to be hidden, so the name before it is taken too: 'name:x@', or '//:x@' when
 * there is no name.
 *
 * Not covered:
 * - An address that can be read in another way than it was meant and is not taken apart, such as name:123/password@host
 *   with no port at the end, or one with an '@' in the password before a '/', '?' or '#' (name:pass@word/more@host).
 * - A password of one character in an address with no name and no http:// in front.
 * - A key in the host name.
 * - A key in the path, as the name of a query or fragment part or in a part without '=', of an address written
 *   without '://'.
 * - A key there, in an address written with '://', that has no run that looks like a key (shorter than 20, letters or
 *   digits only, or cut into shorter runs by another character, such as '-' or '.', as a UUID is), unless it has 20 or
 *   more characters and a digit and either begins as in KEY_BEGINNINGS or is a piece of the path, the query or the
 *   fragment after one that names a key, with only separators between them. A UUID on its own stays readable.
 * - A text that is percent-encoded twice, such as '%252F', is not looked into.
 * - A value in a query or fragment that is no token and whose name does not name a key (such as 'auth' or 'keys'), and
 *   a named one shorter than 8 characters.
 * - A key behind a password with a '?' or '#' that is not percent-encoded: the path, query and fragment are then not
 *   found where they begin.
 */
export function addressSecrets(address: string): string[] {
  const text = address.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  const full = withScheme ? text : `http://${text}`;
  // Cut from the text itself, because URL gives the name and the password only in its own spelling.
  const rest = full.slice(full.indexOf('://') + 3);
  const backslash = BACKSLASH_ENDS.test(full);
  const inPath = withScheme ? pathSecrets(rest, backslash) : [];
  const inFiner = withScheme ? finerSecrets(rest, backslash) : [];
  const inParts = [...querySecrets(rest, withScheme), ...inPath, ...fragmentSecrets(rest, withScheme), ...inFiner];
  return [...new Set([...addressSignInSecrets(full, rest), ...inParts])];
}

/** In these schemes a '\\' ends the host and port as a '/' does; in others it can be part of a password. */
const BACKSLASH_ENDS = /^(https?|wss?|ftp):/i;

/** The texts to hide for the sign-in of an address: `full` with its scheme, `rest` without. */
function addressSignInSecrets(full: string, rest: string): string[] {
  let normalized: string | undefined;
  try { normalized = new URL(full).password; } catch { /* taken apart below */ }
  if (normalized !== undefined) {
    const ends = BACKSLASH_ENDS.test(full) ? /[/\\?#]/ : /[/?#]/;
    const beforePath = rest.split(ends, 1)[0]!;
    const hasPort = (host: string) => /:\d+$/.test(host.split(ends, 1)[0]!);
    const emptyPort = beforePath.endsWith(':');
    // A port of digits with no sign-in can also be the start of a password: name:123/password@host:3128.
    const digits = !beforePath.includes('@') && hasPort(beforePath);
    const meantOtherwise = (emptyPort || digits)
      && signInEnds(rest).some((at) => at >= beforePath.length && (emptyPort || hasPort(rest.slice(at + 1))));
    if (!meantOtherwise) {
      const authority = rest.split(/[/?#]/, 1)[0]!;
      return signInSecrets(authority.slice(0, Math.max(0, authority.lastIndexOf('@'))), normalized);
    }
  }
  const first = rest.indexOf('@');
  const alone = first < 0 || rest.slice(0, first).includes(':') ? [] : signInSecrets(rest.slice(0, first));
  return [...alone, ...signInEnds(rest).flatMap((at) => signInSecrets(rest.slice(0, at)))];
}

/**
 * The texts to hide for one part of a query or fragment: the value when it is a token or named as a key and, `withScheme`,
 * a part without '=' that looks like a key, or the whole of a part whose name does, and that name.
 */
function partSecrets(part: string, withScheme: boolean): string[] {
  const equals = part.indexOf('=');
  if (equals < 0) return withScheme && looksLikeKey(percentDecoded(part)) ? spellings(part) : [];
  const name = part.slice(0, equals), written = part.slice(equals + 1);
  const value = percentDecoded(written);
  const secret = isToken(value) || (value.length >= SHORT_PASSWORD && namesKey(name));
  const keyAsName = withScheme && looksLikeKey(percentDecoded(name));
  return [...(keyAsName ? [...spellings(part), ...spellings(name)] : []), ...(secret ? spellings(written) : [])];
}

/** The texts to hide for the query of an address without its scheme. */
function querySecrets(rest: string, withScheme: boolean): string[] {
  const query = /\?([^#]*)/.exec(rest)?.[1] ?? '';
  return query.split('&').flatMap((part) => partSecrets(part, withScheme));
}

/**
 * The texts to hide for the fragment of an address without its scheme. Each part between '&' is judged as a query part is.
 * To that come what follows the first '?' of a part, judged the same way, and, `withScheme`, the pieces of what stands
 * before that '?' and of the whole of a part without '='.
 */
function fragmentSecrets(rest: string, withScheme: boolean): string[] {
  const hash = rest.indexOf('#');
  if (hash < 0) return [];
  return rest.slice(hash + 1).split('&').flatMap((part) => {
    const mark = part.indexOf('?');
    const after = mark < 0 ? [] : partSecrets(part.slice(mark + 1), withScheme);
    const routes = [...(part.includes('=') ? [] : [part]), ...(mark < 0 ? [] : [part.slice(0, mark)])];
    const inRoutes = withScheme ? routes.flatMap((route) => pieceSecrets(route.split('/'))) : [];
    return [...partSecrets(part, withScheme), ...after, ...inRoutes];
  });
}

/** The percent-encoded separators of a path: '/' and, with `backslash`, '\\'. */
const encodedInPath = (backslash: boolean): RegExp => (backslash ? /%(?:2F|5C)/i : /%2F/i);
/** Those of a query or fragment: also '?', '&', '#' and '='. */
const encodedInQuery = (backslash: boolean): RegExp => (backslash ? /%(?:2F|5C|3F|26|23|3D)/i : /%(?:2F|3F|26|23|3D)/i);

/**
 * The texts to hide for the pieces of the path of an address without its scheme: split at '/' and, with `backslash`, once
 * more at '\\' too, so that a key that holds a '\\' stays hidden whole.
 */
function pathSecrets(rest: string, backslash: boolean): string[] {
  const path = rest.split(/[?#]/, 1)[0]!;
  const split = (at: RegExp) => pieceSecrets(path.split(at).slice(1), encodedInPath(backslash));
  return [...split(/\//), ...(backslash ? split(/[/\\]/) : [])];
}

/** The texts to hide for the finer pieces of the query and the fragment of an address without its scheme. */
function finerSecrets(rest: string, backslash: boolean): string[] {
  const mark = rest.search(/[?#]/);
  if (mark < 0) return [];
  const pieces = rest.slice(mark + 1).split(backslash ? /[/\\?&#=]/ : /[/?&#=]/);
  return pieceSecrets(pieces, encodedInQuery(backslash));
}

/**
 * The texts to hide for pieces of an address, such as those between the '/' of a path, in their order: those of the
 * pieces as they are, and those of the inner pieces when each is parted at `encoded` too. The pieces are parted as they
 * are written, so an inner piece is hidden as it stands in the address. A route has only '/' to part it: what else an
 * encoded text in it holds is found with the finer pieces.
 */
function pieceSecrets(pieces: readonly string[], encoded = /%2F/i): string[] {
  return [...judgedPieces(pieces), ...judgedPieces(pieces.flatMap((piece) => piece.split(encoded)))];
}

/** Each piece that looks like a key, or is a token where the last piece before it that is not empty names a key. */
function judgedPieces(pieces: readonly string[]): string[] {
  let before = '';
  return pieces.flatMap((piece) => {
    const decoded = percentDecoded(piece);
    const secret = looksLikeKey(decoded) || (isToken(decoded) && namesKey(before));
    before = piece || before;
    return secret ? spellings(piece) : [];
  });
}

/** Where the sign-in can end in an address without its scheme: each '@' where what follows can be read as an address. */
function signInEnds(rest: string): number[] {
  const ends: number[] = [];
  // A sign-in without ':' has no password, so only the '@'s after the first ':' are tried.
  const colon = rest.indexOf(':');
  for (let at = colon < 0 ? -1 : rest.indexOf('@', colon); at >= 0; at = rest.indexOf('@', at + 1)) {
    if (URL.canParse(`http://${rest.slice(at + 1)}`)) ends.push(at);
  }
  return ends;
}

/**
 * The texts to hide for a sign-in, name:password or a name alone: those of the password, those of a name that is a
 * token, and the base64 of name:password for either. `normalized` is URL's spelling of the password, if it has one.
 */
function signInSecrets(signIn: string, normalized = ''): string[] {
  const colon = signIn.indexOf(':');
  const name = colon < 0 ? signIn : signIn.slice(0, colon);
  const written = colon < 0 ? '' : signIn.slice(colon + 1);
  const plainName = percentDecoded(name);
  const token = isToken(plainName);
  if (!written && !token) return [];
  const password = percentDecoded(written);
  const forms = written ? [written, password, percentEncoded(password), normalized].filter(Boolean) : [];
  const inAddress = (form: string) => {
    if (form.length > 1) return `:${form}@`;
    return name ? `${name}:${form}@` : `//:${form}@`;
  };
  return [
    ...new Set([
      ...(password.length < SHORT_PASSWORD ? forms.map(inAddress) : forms),
      ...(token ? [name, plainName, percentEncoded(plainName)] : []),
      Buffer.from(`${plainName}:${password}`).toString('base64'),
    ]),
  ];
}

const PROXY_VARIABLES = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'];

/** The texts to hide for the passwords, tokens and keys in the proxy addresses that are set now. */
export const proxySecrets = (): string[] => PROXY_VARIABLES.flatMap((name) => addressSecrets(process.env[name] ?? ''));

/** What a log hider is: the next piece in, the text that is safe to send now out; `flush` gives back what was held. */
export interface LogHider { push(piece: string): string; flush(): string }

/**
 * A hider for a stream of text pieces. A secret that starts at the end of one piece and goes on in the next is still
 * hidden: the end of a piece that could be the start of a secret (at most the longest secret's length minus 1) is held
 * back, as it was written, and joined to the next piece. Where a secret that is already whole reaches into that end, its
 * '***' is sent at once and the hider remembers how much of what it holds that stands for. Nothing else is dropped and
 * the order is kept; `flush` returns what is still held.
 */
export function makeLogHider(secrets: Iterable<string>): LogHider {
  const list = [...secrets].filter((s) => s.length >= SHORTEST_SECRET);
  const keep = list.reduce((n, s) => Math.max(n, s.length - 1), 0);
  let held = '', marked = 0;
  /** Where the end of the text that could still grow into a secret begins: the text's length when there is none. */
  const openFrom = (text: string): number => {
    for (let at = Math.max(0, text.length - keep); at < text.length; at++) {
      const tail = text.slice(at);
      if (list.some((s) => s.length > tail.length && s.startsWith(tail))) return at;
    }
    return text.length;
  };
  const send = (text: string, upTo: number): string => {
    const hidden = hideUpTo(text, secretRanges(text, list, marked), upTo);
    held = text.slice(upTo);
    marked = hidden.marked;
    return hidden.out;
  };
  return {
    push(piece) {
      const text = held + piece;
      return send(text, openFrom(text));
    },
    flush: () => send(held, held.length),
  };
}

/**
 * A copy of any JSON value with every secret replaced in every string in it, the names of fields included: outside data,
 * such as what a tool gave back, can be keyed by a key or an address. No entry is lost when names become the same once
 * hidden: a name without a secret stays as it is, and a hidden one that is taken gets a number, as in '*** (2)'.
 *
 * In names only the longSecrets are hidden, since a shorter one can be an ordinary word. Values hide every secret, as
 * redact does.
 */
export function redactDeep<T>(value: T, secrets: Iterable<string>): T {
  const list = [...secrets];
  const inNames = longSecrets(list);
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return redact(v, list);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return fields(v);
    return v;
  };
  const fields = (v: object): object => {
    const entries = Object.entries(v).map(([name, x]) => ({ name, hidden: redact(name, inNames), x }));
    // The names that stay are taken first, so that a hidden one never takes the place of one that follows it.
    const taken = new Set(entries.filter((e) => e.hidden === e.name).map((e) => e.name));
    // The number to try next for each hidden name, so that many of the same do not count from 2 each time.
    const next = new Map<string, number>();
    return Object.fromEntries(entries.map(({ name, hidden, x }) => {
      if (hidden === name) return [name, walk(x)];
      let free = hidden, n = next.get(hidden) ?? 2;
      while (taken.has(free)) free = `${hidden} (${n++})`;
      next.set(hidden, n);
      taken.add(free);
      return [free, walk(x)];
    }));
  };
  return walk(value) as T;
}
