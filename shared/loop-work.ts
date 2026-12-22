// Which loop of a project takes a piece of work (docs/PRODUCT.md, "Projects and loops"). A new feature is built only by the
// Build loop. Everything else (fixes, repairs, tests, audits, docs, chores) is the maintenance loop's while that runs, and
// the Build loop's otherwise. So a task has at most one loop, and the choice is made here only. A 'check' loop takes none,
// and a loop that is stopping takes nothing new. Pure: no I/O.
import type { LoopState } from './loops.ts';

export type LoopJob = 'build' | 'maintain' | 'check';

export interface WorkLoop { id: string; job: LoopJob; state: LoopState; sort: number }

/** The kinds a maintenance loop takes. A new feature, or a kind nobody knows, waits for the Build loop. */
const MAINTENANCE_KINDS: readonly string[] = ['fix', 'repair', 'test', 'audit', 'docs', 'chore'];

/** The running loop with this job that comes first: the lowest sort, then the id. */
function running<T extends WorkLoop>(loops: readonly T[], job: LoopJob): T | null {
  return loops.filter((l) => l.job === job && l.state === 'running')
    .sort((a, b) => a.sort - b.sort || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0] ?? null;
}

/** The loop that takes a task of this kind now; null when none does. */
export function loopFor<T extends WorkLoop>(kind: string, loops: readonly T[]): T | null {
  const build = running(loops, 'build');
  return MAINTENANCE_KINDS.includes(kind) ? running(loops, 'maintain') ?? build : build;
}

/**
 * The loop whose limits the work of the whole project runs under (the lead, the product manager, the tests of the main
 * line, releases): the Build loop when it runs, else the maintenance loop; null when neither runs.
 */
export const projectLoop = <T extends WorkLoop>(loops: readonly T[]): T | null => running(loops, 'build') ?? running(loops, 'maintain');
