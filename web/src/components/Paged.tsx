// A long list. UX: E-ink has pages instead of scrolling ("Next page"); everywhere else the list just scrolls.
import { useState } from 'react';
import type { ReactNode } from 'react';
import { useAppearance } from '../lib/appearance.ts';
import { Button } from './Button.tsx';

/** `keyOf` names an item, so one that leaves does not take the keyboard from the ones below it; left out, its place does. */
export function Paged<T>({ items, pageSize = 8, label, keyOf, children }: { items: readonly T[]; pageSize?: number; label: string; keyOf?: (item: T) => string | number; children: (item: T) => ReactNode }) {
  const eink = useAppearance()[0] === 'eink';
  const [page, setPage] = useState(0);
  const pages = Math.max(1, Math.ceil(items.length / pageSize));
  const at = Math.min(page, pages - 1);
  const shown = eink ? items.slice(at * pageSize, (at + 1) * pageSize) : items;
  return (
    <div>
      <ul aria-label={label} className="space-y-2">{shown.map((x, i) => <li key={keyOf ? keyOf(x) : i}>{children(x)}</li>)}</ul>
      {eink && pages > 1 && (
        <nav aria-label={`${label}, pages`} className="mt-3 flex items-center gap-3">
          <Button disabled={at === 0} onClick={() => setPage(at - 1)}>Previous page</Button>
          <span className="figures">Page {at + 1} of {pages}</span>
          <Button disabled={at === pages - 1} onClick={() => setPage(at + 1)}>Next page</Button>
        </nav>
      )}
    </div>
  );
}
