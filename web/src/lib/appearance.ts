// The four appearances (UX: Four appearances from one set of tokens). One class on <html>, kept per device in
// localStorage, never on the server. web/public/theme.js applies the saved one before first paint.
import { useSyncExternalStore } from 'react';
import { APPEARANCES, DEFAULT_APPEARANCE } from '../../../shared/api.ts';
import type { Appearance } from '../../../shared/api.ts';

export const APPEARANCE_KEY = 'vibmngr-appearance';
export const APPEARANCE_LABEL: Record<Appearance, string> = { light: 'Light', dark: 'Dark', amoled: 'AMOLED', eink: 'E-ink' };

const isAppearance = (x: unknown): x is Appearance => APPEARANCES.includes(x as Appearance);
const subs = new Set<() => void>();
let current: Appearance | null = null;

function saved(): Appearance {
  try { const v = localStorage.getItem(APPEARANCE_KEY); if (isAppearance(v)) return v; } catch { /* storage may be off */ }
  return DEFAULT_APPEARANCE;
}

export function getAppearance(): Appearance { return (current ??= saved()); }

/** Puts the class on <html> without saving (used at start-up, when theme.js has already done it). */
export function paintAppearance(a: Appearance, root: { classList: { remove(...c: string[]): void; add(c: string): void } } | undefined = typeof document === 'undefined' ? undefined : document.documentElement) {
  if (!root?.classList) return;
  root.classList.remove(...APPEARANCES.map((x) => `t-${x}`));
  root.classList.add(`t-${a}`);
}

/** Applies and saves a choice at once; every screen that reads it redraws. */
export function setAppearance(a: Appearance) {
  if (!isAppearance(a)) return;
  current = a;
  paintAppearance(a);
  try { localStorage.setItem(APPEARANCE_KEY, a); } catch { /* the choice still applies until the page closes */ }
  subs.forEach((f) => f());
}

export const isEink = () => getAppearance() === 'eink';

const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
export function useAppearance(): [Appearance, (a: Appearance) => void] {
  return [useSyncExternalStore(subscribe, getAppearance, () => DEFAULT_APPEARANCE), setAppearance];
}

/** For tests: forget what was read, so the next read looks at storage again. */
export function resetAppearance() { current = null; subs.forEach((f) => f()); }
