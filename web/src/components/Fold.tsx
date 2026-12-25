// A part of a screen folded away under its title until it is wanted. UX: Chunking and Hick's Law (a screen starts with what
// matters; the rest is one press away). The native details and summary elements, so the keyboard and screen readers work by
// themselves and nothing moves. Whether it is open is the browser's to keep: a new read of the data leaves it as it was.
import { useId } from 'react';
import type { ReactNode } from 'react';

export function Fold({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  const heading = useId();
  return (
    <section aria-labelledby={heading} className="min-w-0">
      <details>
        {/* Not a flex box: that would take away the browser's own open and closed marker. 10 px above and below make 44 px. */}
        <summary className="box min-h-target cursor-pointer select-none px-3 py-2.5 hover:border-fg">
          <h2 id={heading} className="inline text-lg">{title}</h2>
          {count !== undefined && <span className="figures text-mut"> {count}</span>}
        </summary>
        <div className="space-y-2 pt-2">{children}</div>
      </details>
    </section>
  );
}
