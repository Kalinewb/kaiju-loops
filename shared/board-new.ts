// What moved since the owner last looked. Pure: the device keeps the snapshot, this only compares. UX: show what changed.
import type { BoardCard } from './board.ts';
import type { Stage } from './flow.ts';

/** Each card id with the stage it was in when the owner last looked. */
export type Seen = Record<string, Stage>;

export function seenOf(cards: readonly BoardCard[]): Seen {
  const seen: Seen = {};
  for (const c of cards) seen[c.id] = c.stage;
  return seen;
}

/** Cards that are not in the snapshot or sit in another stage than before. A first visit (no snapshot) marks nothing. */
export function newCardIds(cards: readonly BoardCard[], seen: Seen | null): Set<string> {
  const out = new Set<string>();
  if (!seen) return out;
  for (const c of cards) if (!Object.hasOwn(seen, c.id) || seen[c.id] !== c.stage) out.add(c.id);
  return out;
}
