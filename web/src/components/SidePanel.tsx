// A panel beside or over the page (Idea, Feedback, View, later a card's detail). UX: keep the context on screen (Working
// Memory): on a wide screen it opens under the top bar and the page stays visible; on a phone it is a full sheet.
// Escape and Close close it, Tab stays inside (unless `trap` is off), the keyboard goes back to where it was, and Back closes it on a phone.
// `docked` is the phone's way of pointing at the page behind: the panel is only a strip at the bottom, no more than half
// the screen, and the space above it takes the taps.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { holdFocus, keepTabInside } from '../lib/panel.ts';
import { tabStops, useBackCloses, useLayer } from '../lib/ui.ts';
import { isOnTop } from '../lib/layers.ts';
import { Button } from './Button.tsx';

export function SidePanel({ title, onClose, scrim = true, trap = true, docked = false, children }: { title: string; onClose: () => void; scrim?: boolean; trap?: boolean; docked?: boolean; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  const shell = useRef<HTMLDivElement>(null);
  const [before] = useState(() => document.activeElement as HTMLElement | null);
  const close = useCallback(() => onClose(), [onClose]);
  useLayer(shell, before);
  useBackCloses(shell, close);
  useEffect(() => holdFocus<HTMLElement>(panel.current!, before), [before]);
  // With `trap` off (the panel is asking the owner to point at the page behind it) Tab may leave and Escape is the panel's own to use.
  useEffect(() => {
    if (!trap) return;
    const h = (e: KeyboardEvent) => {
      if (!isOnTop(shell.current)) return;
      if (e.key === 'Escape' && !e.repeat && !e.isComposing) { e.stopPropagation(); close(); return; }
      const next = keepTabInside(e, tabStops(panel.current!), document.activeElement);
      if (next) { e.preventDefault(); next.focus(); }
    };
    window.addEventListener('keydown', h, true); return () => window.removeEventListener('keydown', h, true);
  }, [close, trap]);
  return (
    <div ref={shell} data-panel-shell className={`pointer-events-none fixed inset-0 z-40 flex justify-end wide:top-[var(--topbar-h,3.5rem)] ${docked ? 'items-end' : ''}`}>
      {scrim && <div aria-hidden="true" data-scrim className="enter-fade pointer-events-auto absolute inset-0 bg-scrim" onClick={close} />}
      <div ref={panel} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} data-docked={docked ? '' : undefined}
        className={`enter-panel pointer-events-auto relative flex w-full flex-col overflow-y-auto border-line bg-panel p-4 outline-none ${docked ? 'max-h-[50%] border-t' : 'h-full border-l wide:max-w-panel'}`}>
        <div className="mb-4 flex items-center justify-between gap-3">
          <h2 className="text-xl">{title}</h2>
          <Button variant="quiet" onClick={close}>Close</Button>
        </div>
        {children}
      </div>
    </div>
  );
}
