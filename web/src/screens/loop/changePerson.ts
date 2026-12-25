// A person's change, sent from a card (People.tsx): under "Who is in this loop" and in an added loop's row.
import type { SettingsChange } from '../../../../shared/setup-schema.ts';
import { recorded, rereadIfUnanswered } from '../../lib/api.ts';
import { tellRefusal } from '../../lib/tell.ts';
import { toast } from '../../lib/toast.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';
import type { PersonRow } from './People.tsx';

/**
 * The server's words are shown when it refuses, and Undo is offered only when something was recorded. `person` is the one
 * with this id as the card shows them. False when nothing was saved.
 */
export async function changePerson(person: PersonRow | undefined, id: string, what: SettingsChange): Promise<boolean> {
  const name = person?.name ?? 'This person';
  try {
    const { reply, changeId } = await recorded<{ modelId?: string | null }>('PATCH', `/people/${encodeURIComponent(id)}`, what, 'action_no_answer');
    // Another AI provider can take the exact model with it (server/routes/people.ts): say so, since only Advanced mode shows it.
    const cleared = 'provider_id' in what && !('model_id' in what) && !!person?.modelId && reply?.modelId === null;
    const text = 'working' in what ? (what.working ? `${name} is working.` : `${name} is resting. Nothing is lost.`)
      : cleared ? `Changed ${name}. The exact model was cleared, because it belongs to the other AI provider.` : `Changed ${name}.`;
    if (changeId) offerUndo(text, () => undoChange(changeId));
    else toast('Nothing was changed.');
    return true;
  } catch (x) {
    tellRefusal(x);
    rereadIfUnanswered(x);
    return false;
  }
}
