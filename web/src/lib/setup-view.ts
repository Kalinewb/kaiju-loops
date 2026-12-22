// Guided (one question per step) or All settings (one page). Both edit the same settings; the choice is remembered.
import { defaultSetupView } from '../../../shared/api.ts';
import type { SetupView } from '../../../shared/api.ts';
import { getMe, patchPrefsRecorded, reloadMe, useMe } from './me.ts';
import { getMode, useMode } from './mode.ts';
import { offerUndo, undoChange } from './undo.ts';
import { toast } from './toast.ts';

export const SETUP_VIEW_LABEL: Record<SetupView, string> = { guided: 'Guided', all: 'All settings' };
export const getSetupView = (): SetupView => { const m = getMe(); return m?.setup ?? defaultSetupView(getMode()); };
export const useSetupView = (): SetupView => { const m = useMe(); const mode = useMode(); return m?.setup ?? defaultSetupView(mode); };

/** Changes the view at once and shows what changed. Undo is offered when the server recorded the change, and restores exactly what was stored (nothing, for someone who never chose). */
export async function setSetupView(next: SetupView) {
  const old = getSetupView();
  if (next === old) return;
  const { saved, changeId } = await patchPrefsRecorded({ setup: next });
  if (!saved) return;
  const text = `Setup now opens as ${SETUP_VIEW_LABEL[next]}.`;
  if (!changeId) { toast(text); return; }
  offerUndo(text, async () => { await undoChange(changeId); await reloadMe(); }, `Back to ${SETUP_VIEW_LABEL[old]}.`);
}
