// Guided (one question per step) or All settings (one page). Both edit the same settings; the choice is remembered.
import { defaultSetupView } from '../../../shared/api.ts';
import type { SetupView } from '../../../shared/api.ts';
import { getMe, patchPrefs, useMe } from './me.ts';
import { getMode, useMode } from './mode.ts';
import { offerUndo } from './undo.ts';

export const SETUP_VIEW_LABEL: Record<SetupView, string> = { guided: 'Guided', all: 'All settings' };
export const getSetupView = (): SetupView => { const m = getMe(); return m?.setup ?? defaultSetupView(getMode()); };
export const useSetupView = (): SetupView => { const m = useMe(); const mode = useMode(); return m?.setup ?? defaultSetupView(mode); };

/** Changes the view at once and offers Undo. */
export async function setSetupView(next: SetupView) {
  const old = getSetupView();
  if (next === old) return;
  if (await patchPrefs({ setup: next })) offerUndo(`Setup now opens as ${SETUP_VIEW_LABEL[next]}.`, async () => { await patchPrefs({ setup: old }); }, `Back to ${SETUP_VIEW_LABEL[old]}.`);
}
