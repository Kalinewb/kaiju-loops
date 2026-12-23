// A press that is on its way says so at once (UX: Doherty Threshold), the same way in every part of a page (Law of
// Similarity): a line that says it, and every button that sends one is off with that line as its reason.

/** The look of a button that is off. It is not `disabled`, which would drop the keyboard. */
const OFF = 'aria-disabled:cursor-not-allowed aria-disabled:opacity-50';

/** What a button that sends a request gets. `id` is the id of the Saving line, drawn while `busy`. */
export const offWhile = (busy: boolean, id: string) => ({ 'aria-disabled': busy || undefined, 'aria-describedby': busy ? id : undefined, className: OFF });

/** Held in view (above the phone's bar), so it is seen beside whichever button was pressed. */
export function Saving({ id }: { id: string }) {
  return <p id={id} role="status" className="sticky bottom-[calc(var(--spacing-bar)+0.5rem)] w-fit rounded-ui border border-line bg-panel px-3 py-1 text-sm text-mut wide:bottom-2">Saving…</p>;
}
