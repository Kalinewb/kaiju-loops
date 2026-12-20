// How careful the loop is with one change: what the project's stage asks for, and the raise for sensitive areas.
// The table is "Stage and risk" in docs/design/screens.md, with no approval gate (docs/ARCHITECTURE.md, answer 1):
// where the screen says "yours for high", the change merges by itself and the owner is told. Pure: no I/O.
import type { Words } from './api.ts';
import type { ProjectStage } from './runner-api.ts';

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

export function sensitiveHits(files: string[], areas: Area[]): Hit[] {
  return areas.flatMap((area) => {
    const touched = files.filter((file) => area.globs.some((glob) => matches(glob, file)));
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

const STAGE_NAME: Record<Stage, string> = { prototype: 'Prototype', development: 'In development', maintained: 'Maintained' };
const listed = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);
const SHOWN_FILES = 5;

function hitTech(hit: Hit): string {
  const more = hit.files.length - SHOWN_FILES;
  return `"${hit.name}" (${hit.globs.join(', ')}): ${hit.files.slice(0, SHOWN_FILES).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

function reasonFor(stage: Stage, effective: Stage, hits: Hit[]): Reason {
  if (hits.length === 0) {
    return {
      code: 'risk_stage_rules',
      tech: `stage ${stage}: no sensitive area touched, its own rules apply`,
      plain: `This change follows the usual rules of the ${STAGE_NAME[stage]} stage.`,
    };
  }
  const areas = `${hits.length === 1 ? 'a sensitive area' : 'sensitive areas'}: ${listed(hits.map((h) => h.name))}`;
  const detail = hits.map(hitTech).join('; ');
  if (stage === effective) {
    return {
      code: 'risk_already_highest',
      tech: `stage ${stage}: already the highest, not raised; sensitive ${detail}`,
      plain: `This change touches ${areas}. The ${STAGE_NAME[stage]} stage is already the most careful, so its rules stay.`,
    };
  }
  return {
    code: 'risk_raised',
    tech: `stage ${stage} raised to ${effective}; sensitive ${detail}`,
    plain: `This change touches ${areas}. It is handled with more care, by the rules of the ${STAGE_NAME[effective]} stage.`,
  };
}

/** The rules one change is held to. Ask with the planned files at triage, and again with the changed files. */
export function assessChange({ stage, risk, files, areas }: Change): Assessment {
  const hits = sensitiveHits(files, areas);
  const effective = effectiveStage(stage, hits);
  return { stage, effective, raised: effective !== stage, rules: rulesFor(effective, risk), hits, reason: reasonFor(stage, effective, hits) };
}
