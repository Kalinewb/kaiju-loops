// An honest empty state: what is missing, in the product's words, and the one thing to do about it. UX: design the first
// moment (Peak-End Rule); one filled button, passed in as `action`.
import type { ReactNode, RefObject } from 'react';

export function EmptyState({ title, children, action, headingRef }: {
  title: string; children?: ReactNode; action?: ReactNode;
  /** To move the keyboard to the heading. It is not a tab stop. */
  headingRef?: RefObject<HTMLHeadingElement | null>;
}) {
  return (
    <section className="box flex flex-col items-start gap-3 p-6">
      <h2 ref={headingRef} tabIndex={headingRef ? -1 : undefined} className="text-lg">{title}</h2>
      {children && <p className="max-w-prose text-mut">{children}</p>}
      {action}
    </section>
  );
}
