// A short row of exclusive choices (tabs are for places; this is for settings). UX: few choices at a time (Hick's Law).
// Real radio inputs, so the arrow keys and screen readers work without extra code; the chosen one is filled and has its word.
import { useId } from 'react';
import { cx } from '../lib/ui.ts';

export interface SegmentedOption<V extends string> { value: V; label: string }

export function Segmented<V extends string>({ label, value, options, onChange, className }: { label: string; value: V; options: readonly SegmentedOption<V>[]; onChange: (v: V) => void; className?: string }) {
  const name = useId();
  return (
    <fieldset className={cx('m-0 min-w-0 border-0 p-0', className)}>
      <legend className="sr-only">{label}</legend>
      <div className="inline-flex max-w-full flex-wrap overflow-hidden rounded-ui border border-field bg-panel">
        {options.map((o) => (
          <label key={o.value} className="relative flex min-h-target min-w-target cursor-pointer items-center justify-center px-4 text-base font-medium text-mut hover:text-fg has-checked:bg-acc has-checked:text-accfg has-focus-visible:outline-2 has-focus-visible:-outline-offset-4 has-focus-visible:outline-acc has-checked:has-focus-visible:outline-accfg">
            <input type="radio" name={name} value={o.value} checked={value === o.value} onChange={() => onChange(o.value)} className="sr-only" />
            {o.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}
