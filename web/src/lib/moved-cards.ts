// Which board cards changed column between the last answer and this one, so the board can show the move. Nothing is
// stored: the "new" mark (seen-cards.ts) remembers across visits, this only lasts until the next answer. UX: show what changed.
import { useCallback, useState } from 'react';
import { boardColumnName } from '../../../shared/board.ts';
import type { BoardCard } from '../../../shared/board.ts';

/** The ids of the cards in both answers shown in another column. A card not known before has not moved. */
export function movedCardIds(before: readonly BoardCard[], after: readonly BoardCard[]): Set<string> {
  const columns = new Map(before.map((c) => [c.id, boardColumnName(c.stage)]));
  return new Set(after.filter((c) => columns.has(c.id) && columns.get(c.id) !== boardColumnName(c.stage)).map((c) => c.id));
}

const NONE: ReadonlySet<string> = new Set();

/**
 * The cards that moved with this answer, and `settle`, which forgets them: a card drawn again later (a list opened) must not
 * move again. `view` names what is on screen (the project, the layout): answers for two views are not compared.
 */
export function useMovedCards(cards: readonly BoardCard[], view: string): [ReadonlySet<string>, () => void] {
  const [last, setLast] = useState({ cards, view, moved: NONE });
  // Set while drawing, so a card has the mark the first time it is drawn in its new column.
  if (last.cards !== cards || last.view !== view) setLast({ cards, view, moved: last.view === view ? movedCardIds(last.cards, cards) : NONE });
  const settle = useCallback(() => setLast((l) => (l.moved.size ? { ...l, moved: NONE } : l)), []);
  return [last.moved, settle];
}
