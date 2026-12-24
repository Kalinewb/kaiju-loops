// Which ready task is claimed next, and which tasks must wait because they touch the same files as one that is running.
// Ported in small from the loop's pick.py (docs/ARCHITECTURE.md section 5). Its red main line cases are ported in
// test/engine-claim-red-needed.test.ts. Its shares between tracks and its one-feature-at-a-time rule are not part of this
// product.
// Pure: no I/O.
export type Priority = 'critical' | 'high' | 'medium' | 'low';

export interface PickTask {
  id: string;
  title: string;
  kind: string;
  priority: Priority;
  severity: Priority | null;
  queuePin: number;
  /** The rank of the goal it serves (1 is the most important), or null. */
  goalRank: number | null;
  /** Globs the task will touch, plus the files its earlier attempts changed. Empty means not known. */
  files: string[];
  solo: boolean;
  /** When it became ready (epoch ms): the tie-break, oldest first. */
  since: number;
}

const WEIGHT: Record<Priority, number> = { critical: 0, high: 1, medium: 2, low: 3 };
const isRepair = (t: PickTask) => t.kind === 'repair';
const isCritical = (t: PickTask) => t.priority === 'critical' || t.severity === 'critical';

/** Order: repair first, then Critical, then goal rank, then priority, then queue_pin (higher first), then oldest. */
export function compareTasks(a: PickTask, b: PickTask): number {
  const steps: [number, number][] = [
    [isRepair(a) ? 0 : 1, isRepair(b) ? 0 : 1],
    [isCritical(a) ? 0 : 1, isCritical(b) ? 0 : 1],
    [a.goalRank ?? Infinity, b.goalRank ?? Infinity],
    [WEIGHT[a.priority], WEIGHT[b.priority]],
    [-a.queuePin, -b.queuePin],
    [a.since, b.since],
  ];
  for (const [x, y] of steps) if (x !== y) return x < y ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

const WILD = /[*?[{]/;
/** The part of a glob before its first wildcard, and whether the glob had one. */
function stem(glob: string): { prefix: string; wild: boolean } {
  const g = glob.replace(/^\.\//, '');
  const at = g.search(WILD);
  return at < 0 ? { prefix: g, wild: false } : { prefix: g.slice(0, at), wild: true };
}

/** Could these two globs name the same file? Cautious: when unsure, they overlap. */
export function globsOverlap(a: string, b: string): boolean {
  const x = stem(a), y = stem(b);
  if (!x.wild && !y.wild) return x.prefix === y.prefix || y.prefix.startsWith(`${x.prefix.replace(/\/$/, '')}/`) || x.prefix.startsWith(`${y.prefix.replace(/\/$/, '')}/`);
  // A wildcard glob reaches everything below its stem, so the longer stem overlaps when the shorter one starts it.
  return x.prefix.startsWith(y.prefix) || y.prefix.startsWith(x.prefix);
}

/** Do two tasks touch the same part of the project? Tasks with no known files count as one unit together; a solo task runs alone. */
export function filesOverlap(a: Pick<PickTask, 'files' | 'solo'>, b: Pick<PickTask, 'files' | 'solo'>): boolean {
  if (a.solo || b.solo) return true;
  if (a.files.length === 0 && b.files.length === 0) return true;
  if (a.files.length === 0 || b.files.length === 0) return false;
  return a.files.some((x) => b.files.some((y) => globsOverlap(x, y)));
}

/** The first glob pair that overlaps, for the wait's cause ("on server/db.ts"). */
export function overlapOn(a: Pick<PickTask, 'files'>, b: Pick<PickTask, 'files'>): string | undefined {
  for (const x of a.files) for (const y of b.files) if (globsOverlap(x, y)) return stem(x).prefix.length >= stem(y).prefix.length ? x : y;
  return undefined;
}

export interface Skipped { task: PickTask; other: PickTask; on?: string }
export interface Picked { task: PickTask | null; skipped: Skipped[] }

/**
 * The best ready task that overlaps nothing that is running (and nothing already chosen). `running` are the tasks
 * being built, tested, reviewed or merged right now. The skipped tasks, with the task each is waiting for, come back
 * so the wait can be recorded with its cause.
 */
export function pickNext(ready: PickTask[], running: PickTask[]): Picked {
  const skipped: Skipped[] = [];
  for (const task of [...ready].sort(compareTasks)) {
    const other = running.find((r) => r.id !== task.id && filesOverlap(task, r));
    if (other) { skipped.push({ task, other, on: overlapOn(task, other) }); continue; }
    return { task, skipped };
  }
  return { task: null, skipped };
}
