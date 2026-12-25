// "Which part?": the one select for where a plan item belongs, for adding an item and for changing one.
import type { PlanItem, PlanItemKind } from '../../../../shared/plan.ts';
import { Field } from '../../components/Field.tsx';

/** 'whole': the whole app. 'new': the part after the highest. */
export type Part = number | 'whole' | 'new';

/** The part numbers in use, and the number of a new one. Give the dropped items too, so a new part never takes the number
 * of one of theirs. */
export function partsOf(items: readonly PlanItem[]) {
  const numbers = [...new Set(items.flatMap((i) => (i.slice === null ? [] : [i.slice])))].sort((a, b) => a - b);
  return { numbers, next: (numbers.at(-1) ?? 0) + 1 };
}

/** Whether the select has this choice for this kind of item. Only a promise can be about the whole app. */
export const offers = (part: Part, kind: PlanItemKind, numbers: readonly number[]) =>
  part === 'new' || (part === 'whole' ? kind === 'promise' : numbers.includes(part));

/** The number that is sent for a choice. */
export const sliceOf = (part: Part, next: number) => (part === 'whole' ? null : part === 'new' ? next : part);

/** A choice in words, as the select gives it. `next` is the number of a new part. */
export const partName = (part: Part, next: number) => (part === 'whole' ? 'The whole app' : part === 'new' ? `A new part (${next})` : `Part ${part}`);

interface Props { kind: PlanItemKind; numbers: readonly number[]; next: number; value: Part; disabled: boolean; onChange: (part: Part) => void }

export function PartField({ kind, numbers, next, value, disabled, onChange }: Props) {
  return (
    <Field label="Which part?">
      {(c) => (
        <select {...c} disabled={disabled} value={String(value)} onChange={(e) => onChange(e.target.value === 'whole' || e.target.value === 'new' ? e.target.value : Number(e.target.value))}>
          {kind === 'promise' && <option value="whole">{partName('whole', next)}</option>}
          {numbers.map((n) => <option key={n} value={String(n)}>{partName(n, next)}</option>)}
          <option value="new">{partName('new', next)}</option>
        </select>
      )}
    </Field>
  );
}
