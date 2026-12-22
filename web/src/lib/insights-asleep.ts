// Whether Insights counts the hours a machine slept, kept per device in localStorage (like the appearance and the project):
// the choice made once stays made. Only a stored '1' means on; anything else, or storage that fails, means off.
import { useSyncExternalStore } from 'react';

export const ASLEEP_KEY = 'vibmngr-insights-asleep';

const subs = new Set<() => void>();

/** What is stored; read each time, so a second page or a test that clears storage is always honest. */
export function getAsleep(): boolean {
  try { return localStorage.getItem(ASLEEP_KEY) === '1'; } catch { return false; }
}

export function setAsleep(on: boolean) {
  try { localStorage.setItem(ASLEEP_KEY, on ? '1' : '0'); } catch { /* the choice is lost when the page closes */ }
  subs.forEach((f) => f());
}

const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };

/** Whether sleeping hours count, and the setter. */
export function useAsleep(): [boolean, (on: boolean) => void] {
  return [useSyncExternalStore(subscribe, getAsleep, () => false), setAsleep];
}
