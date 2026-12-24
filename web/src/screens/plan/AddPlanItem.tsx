// Plan: the owner adds one more line to what the app must have. "Add to the plan" opens a short form in place: what it is
// (three choices, Hick), what it says and which part. It is sent once, offers Undo, and a refusal keeps all that was typed.
// The keyboard: opening puts it on the chosen kind; after "Add" or "Cancel" it goes back to "Add to the plan", after a
// refused "Add" back to "Add". A keyboard the owner has put somewhere else while it was sent stays there.
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { PLAN_ITEM_TEXT_MAX } from '../../../../shared/plan.ts';
import type { PlanItem, PlanItemKind } from '../../../../shared/plan.ts';
import { Button } from '../../components/Button.tsx';
import { Field } from '../../components/Field.tsx';

const KINDS: readonly (readonly [PlanItemKind, string])[] = [
  ['part', 'Something the app has'],
  ['promise', 'A promise it must keep'],
  ['not_included', 'Something not included'],
];
/** 'whole': the whole app. 'new': the part after the highest. */
type Part = number | 'whole' | 'new';
export interface Added { kind: PlanItemKind; text: string; slice: number | null }

interface Props {
  /** Every item of the project, the dropped ones too, so a new part never takes the number of one of theirs. */
  items: readonly PlanItem[];
  busy: boolean;
  once: (job: () => Promise<void>) => Promise<void>;
  /** Sends the item and says how it went. False when it was refused or not answered. */
  add: (item: Added) => Promise<boolean>;
}

export function AddPlanItem({ items, busy, once, add }: Props) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<PlanItemKind>('part');
  const [text, setText] = useState('');
  /** Null until the owner picks one: then the first choice of the kind stands. */
  const [picked, setPicked] = useState<Part | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const submit = useRef<HTMLButtonElement>(null);
  const chosen = useRef<HTMLInputElement>(null);
  /** Where the keyboard has to go once the page is drawn. */
  const [place, setPlace] = useState<'form' | 'opener' | 'submit' | null>(null);
  useEffect(() => {
    // A switched-off button cannot take the keyboard, so this waits for the change to end.
    if (!place || busy) return;
    ({ form: chosen, opener, submit })[place].current?.focus();
    setPlace(null);
  }, [place, busy]);

  const numbers = [...new Set(items.flatMap((i) => (i.slice === null ? [] : [i.slice])))].sort((a, b) => a - b);
  const next = (numbers.at(-1) ?? 0) + 1;
  const unfinished = items.flatMap((i) => (i.state === 'open' && i.slice !== null ? [i.slice] : []));
  const first: Part = kind === 'promise' ? 'whole' : unfinished.length ? Math.max(...unfinished) : 'new';
  const offered = picked === 'new' || (picked === 'whole' && kind === 'promise') || (typeof picked === 'number' && numbers.includes(picked));
  const part: Part = offered ? picked! : first;

  const close = () => { setOpen(false); setKind('part'); setText(''); setPicked(null); };

  const send = (e: FormEvent) => {
    e.preventDefault();
    const said = text.trim();
    if (!said) return;
    const form = e.currentTarget as HTMLFormElement;
    // Taken now: "Add" is switched off while it is sent, which drops the keyboard.
    const node = submit.current;
    const slice = kind === 'not_included' || part === 'whole' ? null : part === 'new' ? next : part;
    void once(async () => {
      const made = await add({ kind, text: said, slice });
      const here = document.activeElement;
      const stays = !!here && here !== document.body && here !== node && !form.contains(here);
      if (made) close();
      if (!stays) setPlace(made ? 'opener' : 'submit');
    });
  };

  if (!open) return <Button ref={opener} onClick={() => { setOpen(true); setPlace('form'); }}>Add to the plan</Button>;

  return (
    <form aria-label="Add to the plan" className="space-y-3 border-t border-line pt-3" onSubmit={send}>
      <fieldset className="m-0 min-w-0 space-y-1 border-0 p-0">
        <legend className="font-medium">What is it?</legend>
        {KINDS.map(([value, words]) => (
          <label key={value} className="flex min-h-target items-center gap-3">
            <input type="radio" name="plan-item-kind" value={value} ref={kind === value ? chosen : undefined} checked={kind === value} disabled={busy} onChange={() => setKind(value)} />
            {words}
          </label>
        ))}
      </fieldset>
      <Field label="What should it say?">
        {(c) => <input {...c} type="text" maxLength={PLAN_ITEM_TEXT_MAX} readOnly={busy} value={text} onChange={(e) => setText(e.target.value)} />}
      </Field>
      {kind !== 'not_included' && (
        <Field label="Which part?">
          {(c) => (
            <select {...c} disabled={busy} value={String(part)} onChange={(e) => setPicked(e.target.value === 'whole' || e.target.value === 'new' ? e.target.value : Number(e.target.value))}>
              {kind === 'promise' && <option value="whole">The whole app</option>}
              {numbers.map((n) => <option key={n} value={String(n)}>Part {n}</option>)}
              <option value="new">A new part ({next})</option>
            </select>
          )}
        </Field>
      )}
      <div className="flex flex-wrap gap-3">
        <Button ref={submit} type="submit" disabled={busy || !text.trim()}>Add</Button>
        <Button disabled={busy} onClick={() => { close(); setPlace('opener'); }}>Cancel</Button>
      </div>
    </form>
  );
}
