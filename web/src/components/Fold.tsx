// A part of a screen folded away under its title until it is wanted. UX: Chunking and Hick's Law (a screen starts with what
// matters; the rest is one press away). The native details and summary elements, so the keyboard and screen readers work by
// themselves and nothing moves. Whether it is open is the browser's to keep: a new read of the data leaves it as it was.
// A screen that takes a part away and draws it again can start it open and be told when it opens or closes.
// What waits for the owner inside is said in the title, so a closed part never hides it. A screen that moves the keyboard
// to a title or to something inside uses `takeKeyboard`, which opens the part first.
import { useId, useState } from 'react';
import type { ReactNode, Ref } from 'react';

/** Moves the keyboard to an element, opening the fold it is in first. Outside a fold it only moves the keyboard. */
export function takeKeyboard(el: HTMLElement | null | undefined): void {
  el?.closest('details')?.setAttribute('open', '');
  el?.focus();
}

interface FoldProps {
  title: string; count?: number; children: ReactNode;
  /** How many things inside wait for the owner. */
  waiting?: number;
  /** To move the keyboard to the title. It is not a tab stop. */
  headingRef?: Ref<HTMLHeadingElement>;
  /** Open when first drawn. Read only then: a later draw neither opens nor closes it. */
  startOpen?: boolean;
  /** Told each time the part opens or closes. */
  onToggle?: (open: boolean) => void;
}

export function Fold({ title, count, waiting, headingRef, startOpen, onToggle, children }: FoldProps) {
  const heading = useId();
  // Undefined rather than false, so a part that starts closed is left wholly to the browser.
  const [open] = useState(startOpen || undefined);
  return (
    <section aria-labelledby={heading} className="min-w-0">
      <details open={open} onToggle={onToggle && ((e) => onToggle(e.currentTarget.open))}>
        {/* Not a flex box: that would take away the browser's own open and closed marker. 10 px above and below make 44 px. */}
        <summary className="box min-h-target cursor-pointer select-none px-3 py-2.5 hover:border-fg">
          <h2 id={heading} ref={headingRef} tabIndex={headingRef ? -1 : undefined} className="inline text-lg">{title}</h2>
          {count !== undefined && <span className="figures text-mut"> {count}</span>}
          {!!waiting && <span className="font-medium"> · {waiting === 1 ? '1 waits' : `${waiting} wait`} for you</span>}
        </summary>
        <div className="space-y-2 pt-2">{children}</div>
      </details>
    </section>
  );
}
