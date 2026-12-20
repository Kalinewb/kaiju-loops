// When the login runs out during use (a request answers 401), the login screen comes up over the app instead of
// replacing it. The screens under it stay in memory, out of sight, so whatever was typed is still there after logging
// in again. Nothing is written to the device. No React here, so it is tested without a browser.

import type { StartState } from './connection.ts';

/** Where the app is: starting, as it started (connection.ts), or logged in until the login ran out. */
export type AppState = 'loading' | StartState | 'expired';

/** What a 401 leads to. Someone using the app keeps their screens, hidden under the login screen; anyone else sees only the login screen. */
export const afterUnauthorized = (state: AppState): AppState => (state === 'in' || state === 'expired' ? 'expired' : 'out');

interface KeyTarget {
  addEventListener(type: 'keydown', listener: (e: Event) => void, capture: boolean): void;
  removeEventListener(type: 'keydown', listener: (e: Event) => void, capture: boolean): void;
}

/**
 * While logged out, keys reach the login screen only: the hidden screens' own keys (Tab kept inside an open panel,
 * Escape, Ctrl+K for search) must not act out of sight. Typing, Tab and Enter still work on the login screen, as
 * nothing is prevented, only kept from the other listeners. Register it before any screen registers its own, so it
 * runs first. Returns how to stop.
 */
export function keysOnlyForLogin(target: KeyTarget, loggedOut: () => boolean): () => void {
  const hold = (e: Event) => { if (loggedOut()) e.stopImmediatePropagation(); };
  target.addEventListener('keydown', hold, true);
  return () => target.removeEventListener('keydown', hold, true);
}
