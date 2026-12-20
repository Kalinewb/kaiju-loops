// Under 760 px the layout is the phone's: tabs in a bottom bar, a round Idea button (UX: Work like what people know).
import { useSyncExternalStore } from 'react';

export const NARROW_QUERY = '(max-width: 759px)';

function query(): MediaQueryList | null { return typeof matchMedia === 'function' ? matchMedia(NARROW_QUERY) : null; }

export function useNarrow(): boolean {
  return useSyncExternalStore(
    (f) => { const q = query(); q?.addEventListener('change', f); return () => q?.removeEventListener('change', f); },
    () => query()?.matches ?? false,
    () => false,
  );
}
