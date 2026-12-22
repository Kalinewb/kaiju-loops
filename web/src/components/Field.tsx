// A label above its control, with a hint and an error in plain words, or in both wordings. UX: real <label>s (design rule 5); one question first.
import { useId } from 'react';
import type { ReactElement, ReactNode } from 'react';

export function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string | ReactElement | null; children: (control: { id: string; 'aria-describedby': string | undefined; 'aria-invalid': boolean | undefined }) => ReactNode }) {
  const id = useId();
  const note = hint || error ? `${id}-note` : undefined;
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block font-medium">{label}</label>
      {children({ id, 'aria-describedby': note, 'aria-invalid': error ? true : undefined })}
      {error ? <p id={note} role="alert" className="text-sm text-bad">{error}</p> : hint ? <p id={note} className="text-sm text-mut">{hint}</p> : null}
    </div>
  );
}
