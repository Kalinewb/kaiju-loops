// Now's top line: what merged today and how many things wait for the owner. Pure; the screen supplies the counts.
import type { BoardCard } from './board.ts';

/** The merged part alone: "Today: 36 merged (Notch 6, Kaiju Planner 30)", or "Today: nothing has merged yet". */
export function mergedLine(cards: readonly BoardCard[], since: number): string {
  const per = new Map<string, number>();
  let total = 0;
  for (const c of cards) {
    if (c.stage !== 'merged' || c.mergedAt === undefined || c.mergedAt < since) continue;
    per.set(c.projectName, (per.get(c.projectName) ?? 0) + 1);
    total += 1;
  }
  if (total === 0) return 'Today: nothing has merged yet';
  const split = per.size > 1
    ? ` (${[...per].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([n, k]) => `${n} ${k}`).join(', ')})`
    : '';
  return `Today: ${total} merged${split}`;
}

/** The whole line. `waiting` is the number of open questions. */
export function todayLine(cards: readonly BoardCard[], waiting: number, since: number): string {
  const wait = waiting === 1 ? '1 thing waits for you' : waiting > 1 ? `${waiting} things wait for you` : 'nothing waits for you';
  return `${mergedLine(cards, since)} · ${wait}`;
}
