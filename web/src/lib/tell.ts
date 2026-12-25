// What a screen says after it asks the server for a change: the refusal in both wordings, or what was changed with Undo.
// undo.ts must not import this file, as this file imports it.
import { bothWords } from './api.ts';
import { toast } from './toast.ts';
import type { Sentence } from './toast.ts';
import { offerUndo, undoChange } from './undo.ts';

/** A refused or failed request, in both wordings. `before` ("Not saved.") is put in front of each. */
export function tellRefusal(x: unknown, before = '') {
  const { plain, tech } = bothWords(x);
  const lead = before ? `${before} ` : '';
  toast({ plain: lead + plain, tech: lead + tech }, { tone: 'bad' });
}

/** A change the server accepted: `said` with Undo when it was recorded, else `unrecorded` with nothing to undo. */
export function tellChange(changeId: string | undefined, said: Sentence, unrecorded: Sentence = said) {
  if (changeId) offerUndo(said, () => undoChange(changeId));
  else toast(unrecorded);
}
