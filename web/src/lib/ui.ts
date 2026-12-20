// Small shared helpers, lifted from Kaiju Planner's ui.tsx (no Confirm: this product has no confirmation dialogs).
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { backCloses, isOnTop, openLayer } from './layers.ts';
import { keepTabInside } from './panel.ts';

export const cx = (...a: (string | false | undefined | null)[]) => a.filter(Boolean).join(' ');

/** True while the screens are kept out of sight under the login screen (app/KeepUnderLogin.tsx). */
export const OutOfSight = createContext(false);

/**
 * Runs one save at a time, so a second press never makes a second record. A press while one is running does nothing,
 * even before the buttons have been redrawn as disabled; `busy` is for disabling them.
 */
export function useOnce(): [boolean, (job: () => Promise<void>) => Promise<void>] {
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const run = useCallback(async (job: () => Promise<void>) => {
    if (running.current) return;
    running.current = true; setBusy(true);
    try { await job(); } finally { running.current = false; setBusy(false); }
  }, []);
  return [busy, run];
}

/** What Tab can reach in a dialog: not what is switched off, hidden or folded away. */
export const tabStops = (dialog: HTMLElement) => [...dialog.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, summary, [tabindex]:not([tabindex=\'-1\'])')]
  .filter((el) => !el.matches(':disabled') && el.tabIndex !== -1 && (el.checkVisibility?.({ visibilityProperty: true }) ?? el.getClientRects().length > 0));

/**
 * Records a dialog as the one on top while it is open (layers.ts): it owns Tab and Escape, and it is drawn above every dialog
 * that opened before it. `before` is the control the keyboard was on when it opened.
 */
export function useLayer(dialog: RefObject<HTMLElement | null>, before: HTMLElement | null = null, open = true, raise?: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => (open && dialog.current ? openLayer(dialog.current, before, raise?.current ?? dialog.current) : undefined), [dialog, before, open, raise]);
}

/** Has the browser's Back button close this dialog while it is on top, instead of changing the page under it. */
export function useBackCloses(dialog: RefObject<HTMLElement | null>, close: () => void, open = true) {
  const hidden = useContext(OutOfSight); // under the login screen the dialogs are out of sight, so Back leaves them alone
  useLayoutEffect(() => (open && !hidden && dialog.current ? backCloses(dialog.current, close) : undefined), [dialog, close, open, hidden]);
}

/** Tab stays inside this dialog while it is the one on top. */
export function useTabInside(dialog: RefObject<HTMLElement | null>, open = true) {
  useEffect(() => {
    if (!open) return;
    const h = (e: KeyboardEvent) => {
      if (!isOnTop(dialog.current)) return;
      const next = keepTabInside(e, tabStops(dialog.current!), document.activeElement);
      if (next) { e.preventDefault(); next.focus(); }
    };
    window.addEventListener('keydown', h, true); return () => window.removeEventListener('keydown', h, true);
  }, [dialog, open]);
}

/** Names the browser tab after the page ("Plan · VibMngr"). */
export function useTabTitle(title: string) {
  useEffect(() => { document.title = title ? `${title} · VibMngr` : 'VibMngr'; }, [title]);
}
