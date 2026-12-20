// Whether screens refresh by themselves ('live') or wait for "Update now" ('manual', in E-ink).
import { useSyncExternalStore } from 'react';
import { useAppearance } from './appearance.ts';
import { reloadMe } from './me.ts';
import { refreshAll } from './resource.ts';

export type LiveMode = 'live' | 'manual';
export function useLive(): LiveMode { return useAppearance()[0] === 'eink' ? 'manual' : 'live'; }

// "Updated 16:17 · Update now": in E-ink nothing refreshes by itself, so the screen says when it last did and offers a button.

let updated = Date.now();
const subs = new Set<() => void>();
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
export const touchUpdated = () => { updated = Date.now(); subs.forEach((f) => f()); };
export const useUpdated = () => useSyncExternalStore(subscribe, () => updated, () => updated);
const two = (n: number) => String(n).padStart(2, '0');
export const clock = (ms: number) => { const d = new Date(ms); return `${two(d.getHours())}:${two(d.getMinutes())}`; };

/** Reads everything on screen again, then notes the time. */
export async function updateNow() { refreshAll(); await reloadMe(); touchUpdated(); }
