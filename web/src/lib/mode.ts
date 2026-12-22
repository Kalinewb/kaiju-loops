// Simple or Advanced (UX: Simple mode speaks plainly). Kept on the server with the person, so every device agrees.
import type { Mode } from '../../../shared/api.ts';
import { useMe, getMe, patchPrefs } from './me.ts';
import { offerUndo } from './undo.ts';
import { getView, useView } from './view.ts';

export const MODE_LABEL: Record<Mode, string> = { simple: 'Simple', advanced: 'Advanced' };
/** Until the server has answered, the plainer one: nobody is shown a command by mistake. */
export const getMode = (): Mode => (getView() === 'one' ? 'simple' : getMe()?.mode ?? 'simple');
/** In the one view everyone gets the plain wording, whatever mode the server stored. */
export function useMode(): Mode {
  const me = useMe();
  const view = useView();
  return view === 'one' ? 'simple' : me?.mode ?? 'simple';
}

/** Changes the mode at once and offers Undo, which puts the old one back. */
export async function setMode(next: Mode) {
  const old: Mode = getMe()?.mode ?? 'simple'; // the stored one, not the view's
  if (next === old) return;
  if (await patchPrefs({ mode: next })) offerUndo(`Mode is now ${MODE_LABEL[next]}.`, async () => { await patchPrefs({ mode: old }); }, `Back to ${MODE_LABEL[old]}.`);
}
