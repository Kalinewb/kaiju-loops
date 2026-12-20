// How careful the loop is with one change: what the project's stage asks for, and the raise for sensitive areas.
// The table is "Stage and risk" in docs/design/screens.md, with no approval gate (docs/ARCHITECTURE.md, answer 1):
// where the screen says "yours for high", the change merges by itself and the owner is told. Pure: no I/O.
import type { Words } from './api.ts';
import type { ProjectStage } from './runner-api.ts';
import { words } from './words.ts';

export type Stage = ProjectStage;
export type Risk = 'low' | 'medium' | 'high';

export interface Rules {
  /** The change's own checks; its own plus what it touches; the whole suite. */
  tests: 'own' | 'own_and_affected' | 'full';
  review: 'none' | 'ai';
  reviewTier: 'standard' | 'strong';
  merge: 'automatic';
  /** It merges, and the owner is told in "Needs you" with "Undo this merge". */
  tellOwner: boolean;
  deploy: 'after_every_merge' | 'after_clean_batch' | 'on_release';
  mainLineFails: 'keep_going' | 'stop_and_repair' | 'stop_and_undo';
  maxSize: 'any' | 'M' | 'S';
}

export const STAGES: readonly Stage[] = ['prototype', 'development', 'maintained'];

type Row = Omit<Rules, 'reviewTier' | 'tellOwner'> & {
  /** A high-risk change is reviewed on the strong tier and the owner is told. */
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
  return { ...row, reviewTier: extra ? 'strong' : 'standard', tellOwner: extra };
}

/** A part of the project the owner marked as sensitive, under a name in their own words. */
export interface Area { name: string; globs: string[] }
/** A sensitive area a change touches, with the files that fall in it. */
export interface Hit extends Area { files: string[] }

const bare = (path: string) => path.replace(/^\.\//, '');

/** '*' is any characters, '/' included; '?' is one character; everything else is itself. */
function matches(glob: string, file: string): boolean {
  const source = bare(glob).replace(/[.+^${}()|[\]\\*?]/g, (c) => (c === '*' ? '.*' : c === '?' ? '.' : `\\${c}`));
  return new RegExp(`^${source}$`, 's').test(bare(file));
}

/** True when at least one path could match both globs ('*' any characters, '/' included; '?' one character). */
function globsOverlap(a: string, b: string): boolean {
  const seen = new Map<number, boolean>();
  const walk = (i: number, j: number): boolean => {
    const key = i * (b.length + 1) + j;
    const known = seen.get(key);
    if (known !== undefined) return known;
    let result: boolean;
    if (i === a.length && j === b.length) result = true;
    else if (a[i] === '*') result = walk(i + 1, j) || (j < b.length && walk(i, j + 1));
    else if (b[j] === '*') result = walk(i, j + 1) || (i < a.length && walk(i + 1, j));
    else if (i === a.length || j === b.length) result = false;
    else result = (a[i] === '?' || b[j] === '?' || a[i] === b[j]) && walk(i + 1, j + 1);
    seen.set(key, result);
    return result;
  };
  return walk(0, 0);
}

/** The text of a glob before its first '*' or '?'. */
const fixedStart = (glob: string) => glob.slice(0, glob.search(/[*?]/) < 0 ? glob.length : glob.search(/[*?]/));

/**
 * A planned entry counts as touching an area glob when it is that very file, when it is a pattern that could match
 * some of the same paths, or when it is a folder the glob lies under. A literal entry is not taken for a folder
 * against a suffix glob such as "*.service": at merge time the entries are real changed files.
 */
function covers(glob: string, entry: string): boolean {
  if (matches(glob, entry)) return true;
  const area = bare(glob);
  const planned = bare(entry);
  if (/[*?]/.test(planned)) return globsOverlap(area, planned);
  const folder = planned.replace(/\/+$/, '');
  return folder !== '' && fixedStart(area).startsWith(`${folder}/`);
}

export function sensitiveHits(files: string[], areas: Area[]): Hit[] {
  return areas.flatMap((area) => {
    const touched = files.filter((file) => area.globs.some((glob) => covers(glob, file)));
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
  return `"${hit.name}" (${hit.globs.join(', ')}): ${hit.files.slice(0, SHOWN_FILES).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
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
