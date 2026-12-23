// What the forms of an OpenAI-compatible provider share (Jakob's Law: the same field looks and reads the same in each).
import type { Words } from '../../../../shared/api.ts';

/** What the Address field accepts. `next` adds a last clause, for a form after which something else follows. */
export function AddressHint({ id, next = '' }: { id: string; next?: string }) {
  return <p id={id} className="text-mut">It starts with http:// or https://. Do not put the key here{next}.</p>;
}

/** What the server answers to a change of a provider: the note to show. */
export type Reply = { note: { plain: string } };

/** A mistake found on the page: one sentence, the same in both wordings. */
export const mistake = (sentence: string): Pick<Words, 'plain' | 'tech'> => ({ plain: sentence, tech: sentence });
