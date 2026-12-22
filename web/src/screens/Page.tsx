// The frame every screen shares: one heading, named in the tab title, and a region the feedback "pick it" can name.
// In E-ink nothing refreshes by itself, so every screen says when it was updated and offers "Update now" under its heading.
import type { ReactNode, RefObject } from 'react';
import { UpdatedLine } from '../components/UpdatedLine.tsx';
import { useLive } from '../lib/live.ts';
import { useTabTitle } from '../lib/ui.ts';

export function Page({ title, children, headingRef }: {
  title: string; children: ReactNode;
  /** To move the keyboard to the heading. It is not a tab stop. */
  headingRef?: RefObject<HTMLHeadingElement | null>;
}) {
  useTabTitle(title);
  const live = useLive();
  return (
    <div data-pick={`the ${title} page`} className="space-y-4">
      <h1 ref={headingRef} tabIndex={headingRef ? -1 : undefined} className="text-2xl">{title}</h1>
      {live === 'manual' && <UpdatedLine />}
      {children}
    </div>
  );
}
