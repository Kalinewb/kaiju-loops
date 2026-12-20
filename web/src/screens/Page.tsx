// The frame every screen shares: one heading, named in the tab title, and a region the feedback "pick it" can name.
import type { ReactNode } from 'react';
import { useTabTitle } from '../lib/ui.ts';

export function Page({ title, children }: { title: string; children: ReactNode }) {
  useTabTitle(title);
  return (
    <div data-pick={`the ${title} page`} className="space-y-4">
      <h1 className="text-2xl">{title}</h1>
      {children}
    </div>
  );
}
