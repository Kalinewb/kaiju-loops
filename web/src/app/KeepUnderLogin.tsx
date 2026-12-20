import { useEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { OutOfSight } from '../lib/ui.ts';

/** Notes where the keyboard was while it is first drawn: before the screens under it go out of sight. */
function NoteFocus({ into, children }: { into: RefObject<HTMLElement | null>; children: ReactNode }) {
  useState(() => { into.current = (document.activeElement as HTMLElement | null) ?? null; return null; });
  return children;
}

/**
 * The logged-in screens. When the login runs out (`out`), the login screen comes up and the screens stay in memory,
 * not shown, not read aloud and not reachable by keyboard: typed text is still there after logging in again, and no
 * plan is on screen meanwhile. Nothing is stored on the device. Logging out on purpose drops them and reloads the page instead.
 */
export function KeepUnderLogin({ out, login, children }: { out: boolean; login: ReactNode; children: ReactNode }) {
  const before = useRef<HTMLElement | null>(null);
  // Back from the login screen, the keyboard goes where it was.
  useEffect(() => {
    if (out) return;
    const el = before.current; before.current = null;
    if (el?.isConnected) el.focus();
  }, [out]);
  return (
    <>
      {out && <NoteFocus into={before}>{login}</NoteFocus>}
      {/* `contents` adds no box of its own, so the screens lay out as before. */}
      <div hidden={out} className={out ? 'hidden' : 'contents'}>
        <OutOfSight.Provider value={out}>{children}</OutOfSight.Provider>
      </div>
    </>
  );
}
