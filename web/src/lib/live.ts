// Whether screens refresh by themselves ('live') or wait for "Update now" ('manual', in E-ink).
import { useAppearance } from './appearance.ts';
import { reloadMe } from './me.ts';
import { refreshAll, useOldestShownRead } from './resource.ts';

export type LiveMode = 'live' | 'manual';
export function useLive(): LiveMode { return useAppearance()[0] === 'eink' ? 'manual' : 'live'; }

// "Updated 16:17 · Update now": in E-ink nothing refreshes by itself, so the screen says how old it is and offers a button.
// The time is that of the oldest answer on the screen, so a read that failed never makes the page look newer than it is.
export const useUpdated = useOldestShownRead;

/** Reads everything on screen again, and who is signed in. */
export async function updateNow() { refreshAll(); await reloadMe(); }
