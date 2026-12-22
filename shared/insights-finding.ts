// The one finding Insights puts above its charts: where an attempt's time goes, said in a sentence. Pure functions, no I/O.
import type { TestRun, TimeFigures, TimeGroup } from './insights.ts';
import { MODEL_WORK_GROUPS, percent } from './insights.ts';
import { testRunLine } from './now-status.ts';

export interface InsightsFinding {
  projectId: string;
  code: 'insight_tests_bottleneck';
  tech: string;
  plain: string;
}

type TimeProject = TimeFigures['projects'][number];

/** The share of a project's time in which a model does the work (the sum of MODEL_WORK_GROUPS), or null with no time. */
export function modelWorkShare(p: Pick<TimeProject, 'totalMs' | 'groups'>): number | null {
  if (!(p.totalMs > 0)) return null;
  return p.groups.filter((g) => MODEL_WORK_GROUPS.includes(g.group)).reduce((n, g) => n + g.ms, 0) / p.totalMs;
}

const TESTS_SHARE_MIN = 0.4;

/** The share of the project's time in the group, from the milliseconds. */
const shareOf = (p: TimeProject, group: TimeGroup) => (p.groups.find((g) => g.group === group)?.ms ?? 0) / p.totalMs;

/** The project's single largest group, or null when there is none or two share the top. */
function largest(p: TimeProject): TimeGroup | null {
  const top = Math.max(0, ...p.groups.map((g) => g.ms));
  if (top <= 0) return null;
  const at = p.groups.filter((g) => g.ms === top);
  return at.length === 1 ? at[0]!.group : null;
}

/** Null, or the project in which checks and tests take at least 40% of an attempt's time and are its largest part (largest share wins). */
export function insightsFinding(time: TimeFigures, runs?: readonly TestRun[]): InsightsFinding | null {
  let best: { p: TimeProject; share: number } | null = null;
  for (const p of time.projects) {
    if (p.note || !(p.totalMs > 0) || largest(p) !== 'tests') continue;
    const share = shareOf(p, 'tests');
    if (share >= TESTS_SHARE_MIN - 1e-9 && (!best || share > best.share)) best = { p, share };
  }
  if (!best) return null;
  const { p, share } = best;
  const model = percent(modelWorkShare(p) ?? 0)!;
  const tests = percent(share)!;
  const run = runs?.find((r) => r.projectId === p.projectId);
  const cause = run && run.minutes !== null && run.testSlots !== null && run.testSlots >= 1
    ? testRunLine(run.minutes, run.testSlots) : null;
  const sentence = cause ? ` ${cause[0]!.toUpperCase()}${cause.slice(1)}.` : '';
  return {
    projectId: p.projectId,
    code: 'insight_tests_bottleneck',
    tech: `${p.name}: group tests is the largest, ${tests} of ${p.totalMs} ms; building+review ${model}`,
    plain: `Tests are the bottleneck in ${p.name}. ${model} of an attempt's time is model work and ${tests} is checks and tests.${sentence}`,
  };
}
