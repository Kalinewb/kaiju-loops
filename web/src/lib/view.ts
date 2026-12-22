// The view choice: two modes (Simple or Advanced) or one view for everyone, where every text is plain first and the
// technical detail is one press deeper. Kept per device in localStorage, never on the server.
import { useSyncExternalStore } from 'react';

export const VIEWS = ['modes', 'one'] as const;
export type View = (typeof VIEWS)[number];
export const VIEW_KEY = 'vibmngr-view';
export const VIEW_LABEL: Record<View, string> = { modes: 'Two modes', one: 'One view for everyone' };

const subs = new Set<() => void>();

/** Read on each call, so there is nothing to reset; an unknown value or unreadable storage reads as 'modes'. */
export function getView(): View {
  try { const v = localStorage.getItem(VIEW_KEY); if (VIEWS.includes(v as View)) return v as View; } catch { /* storage may be off */ }
  return 'modes';
}

export function setView(v: View) {
  if (!VIEWS.includes(v)) return;
  try { localStorage.setItem(VIEW_KEY, v); } catch { /* the choice is lost when the page closes */ }
  subs.forEach((f) => f());
}

const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
export const useView = (): View => useSyncExternalStore(subscribe, getView, () => 'modes');
