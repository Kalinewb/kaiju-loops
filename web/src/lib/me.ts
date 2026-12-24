// The signed-in person and their two choices (mode, setup view), read from GET /api/me and changed with PATCH /api/me/prefs.
// A change shows at once; if the server refuses it or does not answer in time the old value comes back and a message
// says why. With no answer the change may have been made, so what the server holds is read again.
import { useSyncExternalStore } from 'react';
import type { Me, PrefsPatch } from '../../../shared/api.ts';
import { ApiError, api, recorded } from './api.ts';
import { tellRefusal } from './tell.ts';

let me: Me | null = null;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };

export const getMe = () => me;
export function setMe(next: Me | null) { me = next; emit(); }
export const useMe = (): Me | null => useSyncExternalStore(subscribe, getMe, () => null);

/** Reads again, for example when another device changed a preference (stream topic "prefs"). */
export async function reloadMe() { try { setMe(await api.me()); } catch { /* the screen keeps what it has; a 401 is handled by the app */ } }

/** Shows the change at once, sends it and takes the server's answer. When that fails the old value comes back and it
 *  throws. `changeId` is what the server's Undo needs. */
export async function savePrefs(patch: PrefsPatch): Promise<string | undefined> {
  const before = me;
  if (before) setMe({ ...before, ...patch });
  try {
    const { reply, changeId } = await recorded<Me>('PATCH', '/me/prefs', patch, 'action_no_answer');
    setMe(reply);
    return changeId;
  } catch (x) {
    setMe(before);
    if (unanswered(x)) void reloadMe(); // not awaited: the reason is said at once
    throw x;
  }
}

const unanswered = (x: unknown) => x instanceof ApiError && (x.body as { code?: unknown } | undefined)?.code === 'action_no_answer';

/** Saves and says why when it did not work. `saved` says whether it was kept; `changeId` is what Undo needs. */
export async function patchPrefsRecorded(patch: PrefsPatch): Promise<{ saved: boolean; changeId?: string }> {
  if (!me) return { saved: false };
  try { return { saved: true, changeId: await savePrefs(patch) }; }
  catch (x) { tellRefusal(x, unanswered(x) ? '' : 'Not saved.'); return { saved: false }; }
}

/** The same, for callers that only need to know whether it was saved. */
export async function patchPrefs(patch: PrefsPatch): Promise<boolean> {
  return (await patchPrefsRecorded(patch)).saved;
}
