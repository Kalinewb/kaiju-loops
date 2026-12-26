// The rules for what one attempt may change, ported from the loop's guard.sh (docs/ARCHITECTURE.md section 5):
// protected paths, existing tests, append-only files, versions, home dotfiles and uncommitted work.
// Pure: the runner reads the facts from git and passes them in; nothing here touches a file.
// A reason writes a file name with shownPath(); a block's `path` and the rules keep the exact one.
//
// No plain wording is written here. The server writes it from the `guard_blocked` words with the rule and the path.

import { shownPath } from './shown-path.ts';

export type GuardRule =
  | 'owner_only_path' | 'protected_path' | 'test_deleted' | 'test_lines_removed' | 'test_switched_off' | 'ledger_removed'
  | 'version_changed' | 'dotfile_committed' | 'append_only_lost' | 'append_only_exit' | 'uncommitted';

/** One file of the attempt's diff against its base, with renames off. A change of file type counts as 'M'. */
export interface GuardChange {
  status: 'A' | 'M' | 'D';
  /** As git stores it, never quoted or escaped (read the diff with -z). */
  path: string;
  /**
   * Of a modified file, the lines `git diff -U0` shows as removed and added, without their leading - or +.
   * A new test file has its added lines too.
   */
  removedLines?: string[];
  addedLines?: string[];
}

export interface GuardInput {
  changes: GuardChange[];
  /** The "version" of each manifest.json the diff touches, before and after; '' where there is none. */
  versions?: { path: string; before: string; after: string }[];
  /** Tracked files were left changed and not committed. */
  uncommitted: boolean;
  task: { allowPaths?: string[]; ownerAllowPaths?: string[]; allowTestEdits?: boolean };
  config: {
    /** A task opens these with allowPaths. */
    protectedGlobs: string[];
    /** Only ownerAllowPaths opens these. */
    ownerOnlyGlobs: string[];
    testGlobs: string[];
    /** Files that may gain lines but never lose them, such as a test script that holds its own cases. */
    appendOnlyGlobs?: string[];
  };
}

export interface Block { rule: GuardRule; path?: string; tech: string }

/** How much a broken rule matters, lowest first. A rule without a rank comes after these. */
const RANK: Record<string, number> = { test_switched_off: 0, test_deleted: 1, test_lines_removed: 1 };
const rankOf = (rule: string) => (Object.hasOwn(RANK, rule) ? RANK[rule]! : 2);

/** A new list with the most important broken rules first: the test rules, then the rest. Equal ones keep their order. */
export function byImportance<T extends { rule: string }>(blocks: readonly T[]): T[] {
  return [...blocks].sort((a, b) => rankOf(a.rule) - rankOf(b.rule));
}

const LEDGER = 'UPSTREAM-LEDGER.md';
/** Home dotfiles a tool can drop into a worktree. Only at the top of the repository. */
const HOME_DOTFILES = ['.bashrc', '.bash_profile', '.profile', '.gitconfig', '.mcp.json', '.npmrc', '.claude/*', '.cache/*', '.npm/*', '.local/*'];

/** One way to switch a test off. `narrows`: it leaves only some tests running, so a new test file may not hold it either. */
interface Switch { form: Pick<RegExp, 'test'>; narrows?: true }
interface Language {
  files: RegExp;
  /** What starts a comment: `//` and `/* *\/`, or `#`. */
  comments: 'slash' | 'hash';
  /** A quoted run that is a string. Left out: any run between two ', " or ` signs. */
  strings?: RegExp;
  switches: Switch[];
  /** The language writes patterns between slashes, whose quotes open no string. */
  patterns?: true;
  /** The language can write an object's key as a string in square brackets: `['skip']: true`. */
  computedNames?: true;
}

/** A test call of JavaScript, with what may be chained to it, as in `test.describe` or `it.concurrent`. */
const JS_CALL = String.raw`(?<![\w$])(?:test|it|describe|suite)(?:\s*\.\s*\w+)*?`;
/** An argument or a part of one begins after these. After `=>`, `)` or a name, a `{` opens a body instead. */
const BEFORE_VALUE = /^$|[(,?:|&.=]$/;
/** A test call up to its arguments. `it.each` may take its rows as a template. */
const JS_ARGUMENTS = new RegExp(String.raw`${JS_CALL}\s*(?:${'``'}\s*)?\(`, 'g');
/** An object that is spread in begins after these: `...`, brackets, a choice or `&&`. After a name, `(` is a call. */
const SPREAD_VALUE = /(?:\.\.\.|[(?:|&])$/;
/** `}, …`: what follows a test's body. */
const AFTER_BODY = /^\s*\}\s*,\s*/;
/** A line of an object's own. */
const OWN_OBJECT = /^\s*\{/;
/** The `?` of a choice, not of `?.` or `??`. */
const CHOICE = /(?<!\?)\?(?![?.])/y;

/**
 * A line that begins with a branch of a choice, or with `&&`, `||` or `??`, and an object, also in brackets or given to
 * `Object.assign`: `? { …`, `|| ({ …`.
 */
const BRANCH_OBJECT = /^\s*(?:[?:]|&&|\|\||\?\?)(?:\s*\()*\s*(?:\{|Object\.assign\s*\()/;

/** A name, or a path of names: `opts`, `a.b`, `a?.b`. */
const PATH = String.raw`[A-Za-z_$][\w$]*(?:\s*\??\.\s*[A-Za-z_$][\w$]*)*`;
/** What a condition may be compared with: a string, a number or a path of names. */
const VALUE = String.raw`(?:'[^']*'|"[^"]*"|${'`'}[^${'`'}]*${'`'}|-?\d[\w.]*|${PATH})`;
/**
 * A line that begins with a condition: `isWindows && …`, `!a.b ? …`, `os === 'win32' || …`. A keyword such as `return`
 * or `const` has a second word where the sign must be, and what sets something has a `=` there or after the sign.
 * `name?:` is a type. No two `\s*` can meet, so that a long run of space is read only one time.
 */
const CONDITION_LINE = new RegExp(String.raw`^\s*(?:!\s*)*${PATH}(?:\s*(?:[=!]==?|[<>]=?)\s*${VALUE})?\s*(?:\?(?![?.]|\s*:)|(?:&&|\|\||\?\?)(?!=))`);

/** `Object.assign(`, also in brackets. */
const ASSIGN_AHEAD = /^(?:\(\s*)*Object\.assign\s*\(/;

/** A line that begins with a spread, inside an object. `...rows: Row[]` is a parameter and its type. */
const SPREAD_LINE = /^\s*\.\.\.(?![\w$]+\s*(?:\?\s*)?:)/;

/** A line that goes on with an object's keys: `timeout: 5, …`, `['skip']: …`. */
const OWN_KEYS = /^\s*(?:(?:['"][\w$]*['"]?|[\w$]+['"]?|\[\s*(['"`])[\w$]*\1\s*\])\s*)?:/;

/** Where the bracket at `open` closes, or -1 when that is not on the line. */
function closing(code: string, open: number): number {
  for (let i = open, depth = 0; i < code.length; i++) {
    if ('([{'.includes(code[i])) depth++;
    else if (')]}'.includes(code[i]) && --depth === 0) return i;
  }
  return -1;
}

/** `closing` for every bracket of the line at once, so that a very long line is read only one time. */
function closings(code: string): Map<number, number> {
  const ends = new Map<number, number>();
  const opened: number[] = [];
  for (let i = 0; i < code.length; i++) {
    if ('([{'.includes(code[i])) opened.push(i);
    else if (')]}'.includes(code[i]) && opened.length) ends.set(opened.pop()!, i);
  }
  return ends;
}

/** The last few signs before `at`, without the space between: enough to tell what may begin there. */
function signsBefore(code: string, at: number): string {
  while (at > 0 && /\s/.test(code[at - 1])) at--;
  return code.slice(Math.max(0, at - 3), at);
}

/** Where `Object.assign` begins when the bracket at `open` is its own, or else -1. */
function assignStart(code: string, open: number): number {
  while (open > 0 && /\s/.test(code[open - 1])) open--;
  return code.endsWith('Object.assign', open) ? open - 'Object.assign'.length : -1;
}

/** Where a type that begins at `at` ends: at a `,`, a `;` or a closing bracket that is not the type's own. */
function typeEnd(code: string, at: number): number {
  for (let i = at, depth = 0; i < code.length; i++) {
    if ('([{<'.includes(code[i])) depth++;
    // The `>` of `=>` closes nothing.
    else if (')]}>'.includes(code[i]) && !(code[i] === '>' && code[i - 1] === '=')) {
      if (depth-- === 0) return i;
    } else if (depth === 0 && ',;'.includes(code[i])) return i;
  }
  return code.length;
}

/**
 * Can the call's options start at `at`, after a test's body? In a choice, in what `Object.assign` puts together, or in an
 * object that closes the call, ends the line, or goes on over the next lines. The object may be followed by the name of
 * its type.
 */
function optionsAfterBody(code: string, at: number): boolean {
  if (code[at] !== '{') return ASSIGN_AHEAD.test(code.slice(at)) || /^[^{}]*\?/.test(code.slice(at));
  const end = closing(code, at);
  if (end < 0 || /^\{.*\}\s*\)/.test(code.slice(at))) return true;
  let rest = code.slice(end + 1);
  const type = /^\s*(?:as|satisfies)\b/.exec(rest);
  if (type) rest = rest.slice(typeEnd(rest, type[0].length));
  return /^\s*(?:,\s*)?(?:\)|$)/.test(rest);
}

/**
 * Is one of the keys set (not to false), or in short form, in an object that is itself an argument, or that is spread
 * into one? Reads from `from`: the arguments of a call, or with `inside` the keys of an object. Deeper calls, arrays,
 * objects and bodies do not count. `Object.assign` is no deeper call: what it is given becomes the object.
 */
function keyInArguments(code: string, from: number, key: RegExp, inside: boolean): boolean {
  // What is open: an argument object ('spreading' while it takes in a `...`), brackets that only group an argument or
  // what is spread (those of `Object.assign` too), or anything deeper.
  const open: ('object' | 'spreading' | 'group' | 'spread' | 'other')[] = inside ? ['object'] : [];
  const keyAt = (at: number) => { key.lastIndex = at; return key.test(code); };
  if (inside && keyAt(from)) return true;
  const ends = closings(code);
  // The choices among the arguments that still wait for their `:`.
  let choices = 0;
  for (let i = from; i < code.length; i++) {
    const c = code[i];
    // Brackets that group open only where an argument or what is spread can begin, so the last one tells for them.
    const among = (open.at(-1) ?? 'group') === 'group';
    if ('([{'.includes(c)) {
      const spread = open.at(-1) === 'spreading' || open.at(-1) === 'spread';
      // The brackets of `Object.assign` begin where its name does, and each object given to it is an argument object.
      const assign = c === '(' ? assignStart(code, i) : -1;
      const argument = (among || spread) && (spread ? SPREAD_VALUE : BEFORE_VALUE).test(signsBefore(code, assign < 0 ? i : assign));
      // Brackets followed by a body or a type hold parameters, such as `({ skip }) => …`. In a choice, a `:` is no type,
      // and what is spread is most often in a choice.
      const end = argument && c === '(' && assign < 0 ? ends.get(i) ?? -1 : -1;
      const parameters = end >= 0 && (choices || spread ? /^\s*(?:=>|\{)/ : /^\s*(?:=>|\{|:)/).test(code.slice(end + 1));
      open.push(argument && c === '{' ? 'object' : argument && c === '(' && !parameters ? (spread && assign < 0 ? 'spread' : 'group') : 'other');
    } else if (')]}'.includes(c)) {
      if (!open.length) return false;
      open.pop();
      continue;
    } else if (c !== ',') {
      if (open.at(-1) === 'object' && code.startsWith('...', i)) {
        open[open.length - 1] = 'spreading';
        i += 2;
        continue;
      }
      CHOICE.lastIndex = i;
      if (among && CHOICE.test(code)) choices++;
      else if (among && c === ':' && choices) choices--;
      continue;
    } else if (open.at(-1) === 'spreading') open[open.length - 1] = 'object';
    if (open.at(-1) === 'object' && keyAt(i + 1)) return true;
  }
  return false;
}

/**
 * skip, only or todo as an option: in the arguments of a test call, after its body, in an object on a line of its own or
 * after the `?`, `:`, `&&`, `||` or `??` that begins one, on a line that begins with a condition, or on a line that goes
 * on with an object's keys or a spread. Where an argument can begin, an object given to `Object.assign` counts too. The
 * name may be written in quotes, or as `['skip']`.
 */
function jsOptions(names: string): Switch['form'] {
  // `off` is what may follow the `:` of a key that switches nothing off.
  // In square brackets only with a `:`, as `['skip']` alone is a list.
  const computed = String.raw`\[\s*['"${'`'}](?:${names})['"${'`'}]\s*\]\s*(?=:)`;
  const plain = String.raw`['"]?(?:${names})['"]?\s*(?=[:,}]|$)`;
  const keyUnless = (off: string) => new RegExp(String.raw`\s*(?:${computed}|${plain})(?!:\s*(?:${off}))`, 'y');
  const key = keyUnless(String.raw`false\b`);
  // Pages of a list are often written after a condition or a sign, or spread in, so there a plain number is data.
  const branchKey = keyUnless(String.raw`false\b|-?\d[\w.]*\s*(?:[,}]|$)`);
  return {
    test(code) {
      for (const call of code.matchAll(JS_ARGUMENTS)) {
        let open = call.index + call[0].length - 1;
        // In `it.each(rows)('a', …)` the arguments of the last call are the test's.
        for (let end = closing(code, open); end >= 0; end = closing(code, open)) {
          const next = /^\s*\(/.exec(code.slice(end + 1));
          if (!next) break;
          open = end + next[0].length;
        }
        if (keyInArguments(code, open + 1, key, false)) return true;
      }
      const after = AFTER_BODY.exec(code);
      if (after && optionsAfterBody(code, after[0].length)) return keyInArguments(code, after[0].length, key, false);
      const object = OWN_OBJECT.exec(code);
      if (object) return keyInArguments(code, object[0].length, key, true);
      // Read from the start of the line, so that its `?` is known to be a choice.
      if ((BRANCH_OBJECT.test(code) || CONDITION_LINE.test(code)) && keyInArguments(code, 0, branchKey, false)) return true;
      if (SPREAD_LINE.test(code) && keyInArguments(code, 0, branchKey, true)) return true;
      // Without braces only a key that is set starts such a line: a lone `skip,` could be anything.
      return OWN_KEYS.test(code) && keyInArguments(code, 0, key, true);
    },
  };
}

/** What switches a test off, by language. A file of another kind is not read. */
const LANGUAGES: Language[] = [
  { // JavaScript and TypeScript
    files: /\.[cm]?[jt]sx?$/,
    comments: 'slash',
    patterns: true,
    computedNames: true,
    switches: [
      { form: new RegExp(String.raw`${JS_CALL}\s*\.\s*(?:skip|skipIf|runIf|todo)\b`) },
      { form: new RegExp(String.raw`${JS_CALL}\s*\.\s*only\b`), narrows: true },
      // Inside a test body, node:test's `t.skip()` lets a failure pass.
      { form: /(?<![.\w$])t\.(?:skip|todo)\s*\(/ },
      { form: /(?<![.\w$]|function )x(?:test|it|describe|suite)\s*[.(]/ },
      { form: /(?<![.\w$]|function )f(?:test|it|describe|suite)\s*[.(]/, narrows: true },
      { form: jsOptions('skip|todo') },
      { form: jsOptions('only'), narrows: true },
    ],
  },
  { // Python
    files: /\.py$/,
    comments: 'hash',
    switches: [
      { form: /\bpytest\s*\.\s*(?:mark\s*\.\s*)?(?:skip|skipif|xfail)\b/ },
      { form: /\bunittest\s*\.\s*(?:skip\w*|SkipTest)\b|\.skipTest\s*\(|^\s*@skip(?:If|Unless)?\b/ },
    ],
  },
  { // Go
    files: /\.go$/,
    comments: 'slash',
    switches: [{ form: /\b(?:t|b|f|tb)\.Skip(?:Now|f)?\b/ }],
  },
  { // Rust
    files: /\.rs$/,
    comments: 'slash',
    // A single ' also starts a lifetime, so only one character between two of them is a string.
    strings: /^(?:"(?:\\.|[^"\\])*"|'(?:\\.[^']*|[^'\\])')/,
    switches: [{ form: /#!?\[\s*(?:ignore\b|cfg_attr\b.*\bignore\b)/ }],
  },
  { // Java and Kotlin
    files: /\.(?:java|kts?)$/,
    comments: 'slash',
    switches: [{ form: /@(?:[\w.]+\.)?(?:Disabled\w*|Ignore)\b/ }],
  },
  { // Ruby
    files: /\.rb$/,
    comments: 'hash',
    switches: [
      // The word as a call of its own, not a name that is set, read or passed on.
      { form: /(?<![.\w:@$])(?:skip|pending)(?![\w?!])(?!\s*(?:=(?!=)|[.:,)\]]))/ },
      { form: /(?<![.\w:@$])x(?:it|describe|context|specify)(?![\w?!])(?!\s*=)/ },
      { form: /(?<![.\w:@$])f(?:it|describe|context)(?![\w?!])(?!\s*=)/, narrows: true },
      { form: /^\s*(?:RSpec\.)?(?:it|describe|context|specify)\b.*,\s*(?::(?:skip|pending)\b|(?:skip|pending):(?!\s*false\b))/ },
    ],
  },
];

const QUOTED = /^(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/;

/** A pattern between slashes, where one can start: a `/` after a value divides. */
const PATTERN = /^\/(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[])+\//;
const BEFORE_PATTERN = /(?:^|=>|[(,=:[!&|?{};]|\breturn)\s*$/;

/**
 * The line with its comments and the insides of its strings taken out, as far as the one line tells. A string or comment
 * that began on an earlier line cannot be seen, and a quote that never closes stays: what is in doubt counts.
 */
function codeOf(line: string, { comments, strings = QUOTED, patterns, computedNames }: Language): string {
  let code = '';
  for (let i = 0; i < line.length; i++) {
    const rest = line.slice(i);
    if (comments === 'hash' ? rest[0] === '#' : rest.startsWith('//')) break;
    if (comments === 'slash' && rest.startsWith('/*')) {
      const end = line.indexOf('*/', i + 2);
      if (end < 0) break;
      code += ' ';
      i = end + 1;
      continue;
    }
    if (rest[0] === '\\') { code += rest.slice(0, 2); i++; continue; }
    const pattern = patterns && rest[0] === '/' && BEFORE_PATTERN.test(code) ? PATTERN.exec(rest)?.[0] : undefined;
    if (pattern) { code += '//'; i += pattern.length - 1; continue; }
    const string = strings.exec(rest)?.[0];
    if (!string) { code += rest[0]; continue; }
    // A quoted name of an option stays readable: `{ 'skip': true }`, and where the language has it `{ ['skip']: true }`.
    // Elsewhere `opts['skip'] : nil` reads a value, and keeping the word there would look like a call of it.
    const after = rest.slice(string.length);
    const named = /^(?:skip|only|todo)$/.test(string.slice(1, -1))
      && (/^\s*:/.test(after) || (computedNames && /^\s*\]\s*:/.test(after) && signsBefore(line, i).endsWith('[')));
    code += named ? string : string[0] + string.at(-1);
    i += string.length - 1;
  }
  return code;
}

/** The added lines that switch a test off; in a new file, only those that leave other tests out of the run. */
function switchedOff(path: string, addedLines: string[], isNew: boolean): string[] {
  const language = LANGUAGES.find((l) => l.files.test(path));
  if (!language) return [];
  const switches = isNew ? language.switches.filter((s) => s.narrows) : language.switches;
  return addedLines.filter((line) => {
    const code = codeOf(line, language);
    return switches.some((s) => s.form.test(code));
  });
}

/** Makes a line or a file name of the change ready to be written, such as with its keys hidden. The rules judge it as it is. */
export type ShowLine = (line: string) => string;

/**
 * Every rule the attempt breaks, in the order of its changes. An empty list means it is clean. `show` is for the names
 * and lines a reason writes, and is used before a name is escaped or a line is cut.
 */
export function checkGuard({ changes, versions = [], uncommitted, task, config }: GuardInput, show: ShowLine = (line) => line): Block[] {
  const blocks: Block[] = [];
  const block = (rule: GuardRule, path: string, tech: string) => blocks.push({ rule, path, tech });

  for (const { status, path, removedLines = [], addedLines = [] } of changes) {
    const ownerOpened = matchesAny(path, task.ownerAllowPaths);
    const removed = removedLines.length;
    // Hidden before it is escaped: a key with a quote or a backslash would no longer be recognised afterwards.
    const name = shownPath(show(path));

    // The first of these that fits decides; the order is what lets a task open one kind of path and not another.
    if (ownerOpened) {
      // The owner opened it.
    } else if (inProjectList(path, config.ownerOnlyGlobs)) {
      block('owner_only_path', path, `owner-only path changed (${status}): ${name}`);
    } else if (matchesAny(path, task.allowPaths)) {
      // The task opened it.
    } else if (status === 'M' && inProjectList(path, config.appendOnlyGlobs)) {
      if (removed > 0) block('append_only_lost', path, `append-only runner lost ${removed} line(s): ${name}${lost(removedLines, show)}`);
      // An exit at the top level would cut the run short, so the cases after it would never run.
      if (addedLines.some((line) => /^(exit|return)\b/.test(line))) block('append_only_exit', path, `append-only runner gained a top-level exit/return: ${name}`);
    } else if (status === 'D' && inProjectList(path, config.appendOnlyGlobs) && !inProjectList(path, config.protectedGlobs)
      && !(task.allowTestEdits !== true && inProjectList(path, config.testGlobs))) {
      // Deleting (or renaming: the diff has renames off) takes every line. Protected paths and the test rule below report their own block.
      block('append_only_lost', path, `append-only file deleted, all its lines lost: ${name}`);
    } else if (inProjectList(path, config.protectedGlobs)) {
      block('protected_path', path, `protected path changed (${status}): ${name}`);
    }

    // An existing test stays whole and stays on. A test file the owner opened may be rewritten.
    if (!ownerOpened && task.allowTestEdits !== true && inProjectList(path, config.testGlobs)) {
      if (status === 'D') block('test_deleted', path, `existing test deleted: ${name}`);
      else if (status === 'M' && removed > 0) block('test_lines_removed', path, `existing test lost ${removed} line(s): ${name}${lost(removedLines, show)}`);

      const off = status === 'D' ? [] : switchedOff(path, addedLines, status === 'A');
      if (off.length) {
        const what = status === 'A' ? 'new test file runs only some tests' : 'existing test file switches tests off';
        block('test_switched_off', path, `${what}: ${name}${quoted('added', off, show)}`);
      }
    }

    if (matchesAny(path, HOME_DOTFILES)) block('dotfile_committed', path, `home dotfile committed: ${name}`);

    if (path === LEDGER) {
      if (status === 'D') block('ledger_removed', path, `${LEDGER} is append-only and was deleted`);
      else if (status === 'M' && removed > 0) block('ledger_removed', path, `${LEDGER} is append-only (${removed} line(s) removed)`);
    }

    // Releases are the owner's: a version moves only when they move it.
    if (status === 'M' && (path === 'manifest.json' || path.endsWith('/manifest.json'))) {
      const version = versions.find((v) => v.path === path);
      if (version && version.before !== version.after) block('version_changed', path, `version changed in ${name}: ${version.before} -> ${version.after}`);
    }
  }

  // Uncommitted work is not part of the delivery, so nothing may slip past the review that way.
  if (uncommitted) blocks.push({ rule: 'uncommitted', tech: 'uncommitted changes left in the worktree' });
  return blocks;
}

/** The first lines at fault, under the reason: the next attempt reads them to put them right. */
const quoted = (what: 'lost' | 'added', lines: string[], show: ShowLine) => lines.slice(0, 8).map((line) => `\n  ${what}: ${show(line).slice(0, 200)}`).join('');
const lost = (lines: string[], show: ShowLine) => quoted('lost', lines, show);

const matchesAny = (path: string, globs: readonly string[] = []) => globs.some((glob) => matchesGlob(path, glob));

/**
 * Is the path in one of the project's own lists, such as its owner-only paths? An entry also covers the folder it names
 * and everything in it, with or without the final slash. Not for what a task opens: that is read as it is written.
 */
export function inProjectList(path: string, entries: readonly string[] = []): boolean {
  return entries.some((entry) => {
    const folder = entry.replace(/\/+$/, '');
    return matchesGlob(path, folder) || matchesGlob(path, `${folder}/*`);
  });
}

/**
 * Does the whole path match the glob, as in bash's `[[ $path == $glob ]]`? `*` is any run of characters, slashes
 * too; `?` is one character; `[..]` is one of a class (`[!..]` or `[^..]`: none of it); `\` takes the next character
 * as it is. Named classes such as `[[:digit:]]` and bash's extended groups such as `*(a|b)` are not read: a path
 * rule needs neither, and a bracket in a folder name stays an ordinary sign.
 */
export function matchesGlob(path: string, glob: string): boolean {
  let source = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    const set = c === '[' ? readClass(glob, i) : null;
    if (set) { source += set.source; i = set.end; }
    else if (c === '*') source += '.*';
    else if (c === '?') source += '.';
    else source += (c === '\\' && i + 1 < glob.length ? glob[++i] : c).replace(/[\^$\\.*+?()[\]{}|/]/, '\\$&');
  }
  return new RegExp(`^${source}$`, 'su').test(path);
}

/** The class that opens at `open`, as a regular expression, and where it closes. null: it never closes, so `[` is itself. */
function readClass(glob: string, open: number): { source: string; end: number } | null {
  let i = open + 1;
  const negated = glob[i] === '!' || glob[i] === '^';
  if (negated) i++;
  const first = i;
  const take = () => (glob[i] === '\\' && i + 1 < glob.length ? glob[++i] : glob[i]);
  const literal = (c: string) => c.replace(/[\\[\]^-]/, '\\$&');
  let body = '';
  for (; i < glob.length; i++) {
    // A `]` right at the start is one of the class, not its end.
    if (glob[i] === ']' && i > first) return { source: `[${negated ? '^' : ''}${body}]`, end: i };
    const from = take();
    if (glob[i + 1] === '-' && i + 2 < glob.length && glob[i + 2] !== ']') {
      i += 2;
      const to = take();
      // A range written backwards holds nothing, as in bash.
      if (from <= to) body += `${literal(from)}-${literal(to)}`;
    } else body += literal(from);
  }
  return null;
}
