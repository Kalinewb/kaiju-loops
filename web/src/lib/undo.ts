// No confirmation dialogs: a change is made at once and a message offers Undo (UX: Flow). The Undo steps are made by
// whoever made the change, so each one restores exactly what it changed.
import { ApiError, bothWords, req } from './api.ts';
import { toast } from './toast.ts';

/** Says what changed and offers Undo for ten seconds. A failed Undo says why and, when trying again could work, offers that. */
export function offerUndo(text: string, undo: () => Promise<unknown>, done = 'Undone.') {
  const run = async (): Promise<void> => {
    try { await undo(); toast(done); }
    catch (x) {
      // A lost connection or a server fault may pass, so those can be tried again. A refusal would only be refused again.
      const retry = x instanceof ApiError && (x.status === 0 || x.status >= 500);
      const { plain, tech } = bothWords(x);
      // With no answer in time the Undo may have happened, so the sentence stands alone.
      const lead = x instanceof ApiError && (x.body as { code?: unknown } | undefined)?.code === 'action_no_answer' ? '' : 'Could not undo. ';
      toast({ plain: lead + plain, tech: lead + tech }, { tone: 'bad', action: retry ? { label: 'Try again', run } : undefined });
    }
  };
  return toast(text, { action: { label: 'Undo', run } });
}

/** Undo for a change the server recorded (POST /api/undo/:changeId). */
export const undoChange = (changeId: string) => req('POST', `/undo/${encodeURIComponent(changeId)}`, {}, 'action_no_answer');
