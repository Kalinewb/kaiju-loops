// Which board cards moved since the owner last looked, remembered per device in localStorage (like the project choice).
// The snapshot is read once on mount and saved only when the owner leaves or hides the page, so the marks stay while
// the page is shown. UX: show what changed.
import { useEffect, useMemo, useRef, useState } from 'react';
import { newCardIds, seenOf } from '../../../shared/board-new.ts';
import type { Seen } from '../../../shared/board-new.ts';
import type { BoardCard } from '../../../shared/board.ts';

export const SEEN_KEY = 'vibmngr-seen-cards';
const KEEP = 500;

function read(): Seen | null {
  try {
    const v = JSON.parse(localStorage.getItem(SEEN_KEY) ?? 'null');
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Seen) : null;
  } catch { return null; }
}

function save(old: Seen | null, cards: readonly BoardCard[]) {
  const now = seenOf(cards);
  const merged: Seen = { ...old };
  for (const id of Object.keys(now)) delete merged[id]; // the cards just seen go last, so the oldest are dropped first
  const kept = Object.entries({ ...merged, ...now }).slice(-KEEP);
  try { localStorage.setItem(SEEN_KEY, JSON.stringify(Object.fromEntries(kept))); } catch { /* the marks are lost when the page closes */ }
}

/** The ids of the cards that are new or moved, against what this device saw last time. */
export function useNewCards(cards: readonly BoardCard[]): Set<string> {
  const [snapshot] = useState(read);
  const latest = useRef(cards);
  latest.current = cards;
  useEffect(() => {
    const hide = () => { if (document.visibilityState === 'hidden') save(snapshot, latest.current); };
    document.addEventListener('visibilitychange', hide);
    return () => { document.removeEventListener('visibilitychange', hide); save(snapshot, latest.current); };
  }, [snapshot]);
  return useMemo(() => newCardIds(cards, snapshot), [cards, snapshot]);
}
