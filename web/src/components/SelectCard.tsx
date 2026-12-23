// A large choice with a name and one line saying what it does (modes, goals, presets). UX: presets carry the complexity
// (Tesler's Law). The chosen card is told by a heavier line and the word "Selected", never by colour alone.
import type { ReactNode } from 'react';
import { cx } from '../lib/ui.ts';

export function SelectCard({ name, value, checked, onSelect, title, mark, children, className }: { name: string; value: string; checked: boolean; onSelect: (v: string) => void; title: string; mark?: string; children?: ReactNode; className?: string }) {
  return (
    <label className={cx('box relative block min-h-target cursor-pointer p-4 hover:border-fg has-checked:border-2 has-checked:border-acc has-checked:bg-accs has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-acc', className)}>
      <input type="radio" name={name} value={value} checked={checked} onChange={() => onSelect(value)} className="sr-only" />
      <span className="flex items-center justify-between gap-3">
        <span className="flex flex-wrap items-baseline gap-x-2">
          <span className="text-lg font-semibold">{title}</span>
          {mark && <span className="text-sm font-medium text-mut">{mark}</span>}
        </span>
        {checked && <span className="text-sm font-medium text-acc">Selected</span>}
      </span>
      {children && <span className="mt-1 block text-mut">{children}</span>}
    </label>
  );
}
