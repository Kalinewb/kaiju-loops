// The frame every screen shares: one heading, named in the tab title, and a region the feedback "pick it" can name.
// In E-ink nothing refreshes by itself, so every screen says when it was updated and offers "Update now" under its heading.
import type { ReactNode } from 'react';
import { UpdatedLine } from '../components/UpdatedLine.tsx';
import { useLive } from '../lib/live.ts';
import { useTabTitle } from '../lib/ui.ts';

export function Page({ title, children }: { title: string; children: ReactNode }) {
  useTabTitle(title);
  const live = useLive();
  return (
    <div data-pick={`the ${title} page`} className="space-y-4">
      <h1 className="text-2xl">{title}</h1>
      {live === 'manual' && <UpdatedLine />}
      {children}
    </div>
  );
}
