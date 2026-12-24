// How careful the loop is with one change: what the project's stage asks for, and the raise for sensitive areas.
// The table is "Stage and risk" in docs/design/screens.md. Whether a change waits for the owner's OK before it merges
// is the project's choice, read by shared/approvals.ts (high-risk changes by default), not part of this table. Pure: no I/O.
import type { Words } from './api.ts';
import type { ProjectStage } from './runner-api.ts';
import { shownPath } from './shown-path.ts';
import { words } from './words.ts';

export type Stage = ProjectStage;
export type Risk = 'low' | 'medium' | 'high';

export interface Rules {
  /** The change's own checks; its own plus what it touches; the whole suite. */
  tests: 'own' | 'own_and_affected' | 'full';
  review: 'none' | 'ai';
  reviewTier: 'standard' | 'strong';
  merge: 'automatic';
  deploy: 'after_every_merge' | 'after_clean_batch' | 'on_release';
  mainLineFails: 'keep_going' | 'stop_and_repair' | 'stop_and_undo';
  maxSize: 'any' | 'M' | 'S';
}

export const STAGES: readonly Stage[] = ['prototype', 'development', 'maintained'];

type Row = Omit<Rules, 'reviewTier'> & {
  /** A high-risk change is reviewed on the strong tier. */
  extraCareForHighRisk: boolean;
};

const TABLE: Record<Stage, Row> = {
  prototype: { tests: 'own', review: 'none', merge: 'automatic', deploy: 'after_every_merge', mainLineFails: 'keep_going', maxSize: 'any', extraCareForHighRisk: false },
  development: { tests: 'own_and_affected', review: 'ai', merge: 'automatic', deploy: 'after_clean_batch', mainLineFails: 'stop_and_repair', maxSize: 'M', extraCareForHighRisk: false },
  maintained: { tests: 'full', review: 'ai', merge: 'automatic', deploy: 'on_release', mainLineFails: 'stop_and_undo', maxSize: 'S', extraCareForHighRisk: true },
};

export function rulesFor(stage: Stage, risk: Risk): Rules {
  const { extraCareForHighRisk, ...row } = TABLE[stage];
  const extra = extraCareForHighRisk && risk === 'high';
  return { ...row, reviewTier: extra ? 'strong' : 'standard' };
}

/** A part of the project the owner marked as sensitive, under a name in their own words. */
export interface Area { name: string; globs: string[] }
/** A sensitive area a change touches, with the files that fall in it. */
export interface Hit extends Area { files: string[] }

const bare = (path: string) => path.replace(/^\.\//, '');

const WILD = /[*?]/;

/**
 * The form two entries are compared in, so that upper and lower case do not count. It never changes the length, so '?'
 * still takes one character: 'İ' would otherwise become two, and a Greek capital sigma two different small letters
 * depending on what follows it.
 */
const caseless = (text: string) => text.replace(/İ/g, 'i').toLowerCase().replace(/ς/g, 'σ');

// Counted, not /\/+$/: that takes quadratic time on a long run of slashes in the middle.
function unslashed(path: string): string {
  let end = path.length;
  while (path[end - 1] === '/') end--;
  return path.slice(0, end);
}

/**
 * The longest glob that is compared character by character with another one. A longer one, which only a mistake would
 * write, is judged by its fixed start alone and counts as touching whatever it could still reach: a planned file list
 * must never stall or stop a risk decision, and a doubt here means more care, never less.
 */
const LONGEST_GLOB = 1024;
/** A long file against a glob with a wildcard is walked exactly only while file length x glob length stays this small. */
const WALK_BUDGET = 4_000_000;

/**
 * '*' is any characters, '/' included; '?' is one character; everything else is itself. No RegExp: one '.*' per '*'
 * can take exponential time. On a mismatch only the last '*' takes one more character, so the work is at most the two
 * lengths multiplied.
 */
function matches(glob: string, file: string): boolean {
  if (file.length > LONGEST_GLOB && WILD.test(glob) && (glob.length > LONGEST_GLOB || file.length * glob.length > WALK_BUDGET)) {
    return file.startsWith(fixedStart(glob));
  }
  let g = 0;
  let f = 0;
  let star = -1;
  let starFrom = 0;
  while (f < file.length) {
    if (glob[g] === '*') {
      star = g++;
      starFrom = f;
    } else if (glob[g] === '?' || glob[g] === file[f]) {
      g++;
      f++;
    } else if (star >= 0) {
      g = star + 1;
      f = ++starFrom;
    } else return false;
  }
  while (glob[g] === '*') g++;
  return g === glob.length;
}

/**
 * True when at least one path could match both globs ('*' any characters, '/' included; '?' one character). Row by row:
 * row[j] says whether some text fits both the first i characters of `a` and the first j of `b`.
 */
function globsOverlap(a: string, b: string): boolean {
  const startA = fixedStart(a);
  const startB = fixedStart(b);
  if (!startA.startsWith(startB) && !startB.startsWith(startA)) return false;
  if (a.length > LONGEST_GLOB || b.length > LONGEST_GLOB) return true;
  let row = [true];
  for (let j = 1; j <= b.length; j++) row[j] = b[j - 1] === '*' && row[j - 1]!;
  for (let i = 1; i <= a.length; i++) {
    const above = row;
    const x = a[i - 1];
    row = [x === '*' && above[0]!];
    for (let j = 1; j <= b.length; j++) {
      const y = b[j - 1];
      row[j] = x === '*' || y === '*' ? above[j]! || row[j - 1]! : (x === '?' || y === '?' || x === y) && above[j - 1]!;
    }
  }
  return row[b.length]!;
}

/** The text of a glob before its first '*' or '?'. */
const fixedStart = (glob: string) => glob.slice(0, WILD.test(glob) ? glob.search(WILD) : glob.length);

/**
 * The ways one area entry is read. As in git, '**\/' at the start also stands for no folder and '/**\/' in the middle
 * for a single '/', so '**\/auth/**' covers 'auth/login.ts'. Several in a row count as one. An entry with neither is
 * read only as written. The patterns below are fixed, never made from an entry, and take one pass over it.
 */
function readings(glob: string): string[] {
  const area = bare(glob);
  let start = 0;
  while (area.startsWith('**/', start)) start += 3;
  const rest = area.slice(start);
  const atStart = start > 0 ? [`**/${rest}`, rest] : [rest];
  return rest.includes('/**/') ? atStart.flatMap((form) => [form, form.replace(/\/(?:\*\*\/)+/g, '/')]) : atStart;
}

/**
 * A planned entry counts as touching an area glob when it is that very file, when it is a pattern that could match
 * some of the same paths, or when it is a folder the glob lies under. A literal entry is not taken for a folder
 * against a suffix glob such as "*.service": at merge time the entries are real changed files.
 *
 * Upper and lower case do not count: both sides arrive here through `caseless`. A literal entry also counts as a folder
 * when the glob ends in '/*' or '/**' and matches it with one '/' after it, so 'src/auth' counts for '**\/auth/**'. A
 * folder higher up, such as 'src', does not: every folder could then.
 */
function covers(area: string, entry: string): boolean {
  const planned = bare(entry);
  if (WILD.test(planned)) return globsOverlap(area, planned);
  if (matches(area, planned)) return true;
  const folder = unslashed(planned);
  if (folder === '') return false;
  return fixedStart(area).startsWith(`${folder}/`)
    || ((area.endsWith('/*') || area.endsWith('/**')) && matches(area, `${folder}/`));
}

/** An area entry with no wildcard may name a folder: then every path below it is covered too. */
function folderCovers(area: string, entry: string): boolean {
  if (WILD.test(area)) return false;
  const folder = unslashed(bare(area));
  const planned = bare(entry);
  // Of a planned pattern only the fixed start says where it lies: '*.md' could be anywhere, so it is not inside.
  return folder !== '' && (WILD.test(planned) ? fixedStart(planned) : planned).startsWith(`${folder}/`);
}

/**
 * True when the entries of one area hold the whole of a found path, not only a part of what lies in it: an entry is that
 * path, is a folder the path lies in, or is the path followed by '*', '/*' or '/**'. Upper and lower case do not count.
 */
export function areaHolds(globs: readonly string[], path: string): boolean {
  const found = unslashed(bare(caseless(path)));
  return globs.some((glob) => {
    const entry = unslashed(bare(caseless(glob)));
    return [found, `${found}*`, `${found}/*`, `${found}/**`].includes(entry)
      || (entry !== '' && !WILD.test(entry) && found.startsWith(`${entry}/`));
  });
}

/** The found paths that no one of the areas holds (areaHolds), in their order. Several areas may cover them together. */
export function unheldPaths(areas: readonly { globs: readonly string[] }[], paths: readonly string[]): string[] {
  return paths.filter((path) => !areas.some((area) => areaHolds(area.globs, path)));
}

/** A planned list longer than this, or whose entries add up to more characters, is not compared entry by entry. */
export const MAX_PLANNED_FILES = 5000;
export const MAX_PLANNED_CHARS = 1_000_000;
/** How many entries the cautious answer for an oversized list names. */
const CAUTIOUS_FILES = 20;

function oversized(files: string[]): boolean {
  if (files.length > MAX_PLANNED_FILES) return true;
  // One entry alone is already answered quickly by the per-entry limits above (test/risk-long-path.test.ts keeps a
  // million-character single entry judged exactly); the character total only matters once entries add up.
  if (files.length < 2) return false;
  let chars = 0;
  for (const file of files) {
    chars += file.length;
    if (chars > MAX_PLANNED_CHARS) return true;
  }
  return false;
}

export function sensitiveHits(files: string[], areas: Area[]): Hit[] {
  if (oversized(files)) {
    // Too much to compare: every area that has a glob counts as touched, a doubt means more care, never less.
    const first = files.slice(0, CAUTIOUS_FILES);
    return areas.filter((area) => area.globs.length > 0).map((area) => ({ name: area.name, globs: area.globs, files: [...first] }));
  }
  // Only what is compared changes case; the answer keeps the files and entries as they were written.
  const compared = files.map(caseless);
  return areas.flatMap((area) => {
    const entries = area.globs.map(caseless);
    const globs = entries.flatMap(readings);
    const touched = files.filter((_, i) => globs.some((glob) => covers(glob, compared[i]!))
      // Asked of the entry as written: '**/auth' is a pattern, though one of its readings has no wildcard.
      || entries.some((glob) => folderCovers(glob, compared[i]!)));
    return touched.length ? [{ name: area.name, globs: area.globs, files: touched }] : [];
  });
}

/** One column more careful when any sensitive area is touched, however many are. */
export function effectiveStage(stage: Stage, hits: readonly Area[]): Stage {
  if (hits.length === 0) return stage;
  return STAGES[Math.min(STAGES.indexOf(stage) + 1, STAGES.length - 1)]!;
}

export interface Change { stage: Stage; risk: Risk; files: string[]; areas: Area[] }
export interface Reason extends Words { code: 'risk_stage_rules' | 'risk_raised' | 'risk_already_highest' }
export interface Assessment {
  stage: Stage;
  effective: Stage;
  raised: boolean;
  rules: Rules;
  hits: Hit[];
  reason: Reason;
}

const listed = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);
const SHOWN_FILES = 5;

function hitTech(hit: Hit): string {
  const more = hit.files.length - SHOWN_FILES;
  return `"${hit.name}" (${hit.globs.join(', ')}): ${hit.files.slice(0, SHOWN_FILES).map(shownPath).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

/** The recorded reason, in the two wordings of shared/words.ts. */
function reasonFor(stage: Stage, effective: Stage, hits: Hit[]): Reason {
  const code: Reason['code'] = hits.length === 0 ? 'risk_stage_rules' : stage === effective ? 'risk_already_highest' : 'risk_raised';
  const params = { stage, effective, count: hits.length, areas: listed(hits.map((h) => h.name)), detail: hits.map(hitTech).join('; ') };
  return { ...words(code, params), code };
}

/** The rules one change is held to. Ask with the planned files at triage, and again with the changed files. */
export function assessChange({ stage, risk, files, areas }: Change): Assessment {
  const hits = sensitiveHits(files, areas);
  const effective = effectiveStage(stage, hits);
  return { stage, effective, raised: effective !== stage, rules: rulesFor(effective, risk), hits, reason: reasonFor(stage, effective, hits) };
}
