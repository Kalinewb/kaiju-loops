// The signed-in person and their two choices (mode, setup view), read from GET /api/me and changed with PATCH /api/me/prefs.
// A change shows at once; if the server refuses it the old value comes back and a message says why.
import { useSyncExternalStore } from 'react';
import type { Me, PrefsPatch } from '../../../shared/api.ts';
import { api, recorded } from './api.ts';
import { toast } from './toast.ts';

let me: Me | null = null;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };

export const getMe = () => me;
export function setMe(next: Me | null) { me = next; emit(); }
export const useMe = (): Me | null => useSyncExternalStore(subscribe, getMe, () => null);

/** Reads again, for example when another device changed a preference (stream topic "prefs"). */
export async function reloadMe() { try { setMe(await api.me()); } catch { /* the screen keeps what it has; a 401 is handled by the app */ } }

/** Applies the change on screen first, sends it, then takes the server's answer. `saved` says whether it was kept; `changeId` is what Undo needs. */
export async function patchPrefsRecorded(patch: PrefsPatch): Promise<{ saved: boolean; changeId?: string }> {
  const before = me;
  if (!before) return { saved: false };
  setMe({ ...before, ...patch });
  try { const { reply, changeId } = await recorded<Me>('PATCH', '/me/prefs', patch); setMe(reply); return { saved: true, changeId }; }
  catch (x) { setMe(before); toast(`Not saved. ${(x as Error).message}`, { tone: 'bad' }); return { saved: false }; }
}

/** The same, for callers that only need to know whether it was saved. */
export async function patchPrefs(patch: PrefsPatch): Promise<boolean> {
  const before = me;
  if (!before) return false;
  setMe({ ...before, ...patch });
  try { setMe(await api.patchPrefs(patch)); return true; }
  catch (x) { setMe(before); toast(`Not saved. ${(x as Error).message}`, { tone: 'bad' }); return false; }
}
