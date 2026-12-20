// An honest empty state: what is missing, in the product's words, and the one thing to do about it. UX: design the first
// moment (Peak-End Rule); one filled button, passed in as `action`.
import type { ReactNode } from 'react';

export function EmptyState({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <section className="box flex flex-col items-start gap-3 p-6">
      <h2 className="text-lg">{title}</h2>
      {children && <p className="max-w-prose text-mut">{children}</p>}
      {action}
    </section>
  );
}
