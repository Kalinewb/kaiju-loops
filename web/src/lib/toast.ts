// The messages at the bottom of the screen (Toast.tsx draws them). Lifted from Kaiju Planner's toast.tsx: a message can
// carry an action such as Undo, it closes by itself, and its clock waits while the pointer or the keyboard is on it.
import { useSyncExternalStore } from 'react';
import type { Words } from '../../../shared/api.ts';

/** The two wordings of one sentence. */
type Both = Pick<Words, 'plain' | 'tech'>;
/** What a message is made of: one sentence, or a recorded note. A note without a technical wording is one sentence. */
export type Sentence = string | { plain: string; tech?: string };
/**
 * `text` is the plain sentence. `words` is there only when the technical wording differs from it. With `oneWording` only the
 * wording of the person's mode is shown, with no button for the other one.
 */
export interface ToastItem { id: number; text: string; words?: Both; oneWording?: boolean; action?: { label: string; run: () => void | Promise<void> }; tone: 'ok' | 'bad' }
let items: ToastItem[] = []; let seq = 0; const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());
const subscribe = (cb: () => void) => { subs.add(cb); return () => { subs.delete(cb); }; };
export const useToasts = () => useSyncExternalStore(subscribe, () => items, () => items);

type Hold = 'pointer' | 'focus';
/** The clock of each message that closes by itself. It stands still while the pointer or the keyboard is on the message, and goes on with the time it had left (at least 3 s). */
const MIN_LEFT = 3000;
const clocks = new Map<number, { left: number; since: number; held: Set<Hold>; timer?: ReturnType<typeof setTimeout> }>();
function start(id: number) { const c = clocks.get(id); if (c) { c.since = Date.now(); c.timer = setTimeout(() => dismiss(id), c.left); } }
function stop(id: number) { const c = clocks.get(id); if (c?.timer !== undefined) { clearTimeout(c.timer); c.timer = undefined; c.left = Math.max(MIN_LEFT, c.left - (Date.now() - c.since)); } }
/** The pointer or the keyboard is on the message: its countdown waits. */
export function holdToast(id: number, by: Hold = 'pointer') { clocks.get(id)?.held.add(by); stop(id); }
/** Both have left: the countdown goes on with the time it had left. */
export function releaseToast(id: number, by: Hold = 'pointer') { const c = clocks.get(id); if (c?.held.delete(by) && !c.held.size) start(id); }

/** A message with an optional action such as Undo. An error stays until it is closed, unless `ms` says otherwise. */
export function toast(said: Sentence, opts: { action?: ToastItem['action']; tone?: 'ok' | 'bad'; ms?: number; oneWording?: boolean } = {}) {
  const id = ++seq;
  const text = typeof said === 'string' ? said : said.plain;
  const words = typeof said === 'string' || !said.tech || said.tech === said.plain ? undefined : { plain: said.plain, tech: said.tech };
  items = [...items, { id, text, words, oneWording: opts.oneWording, action: opts.action, tone: opts.tone ?? 'ok' }]; emit();
  const ms = opts.ms ?? (opts.tone === 'bad' ? undefined : opts.action ? 10000 : 4000);
  if (ms !== undefined) { clocks.set(id, { left: ms, since: 0, held: new Set() }); start(id); }
  return id;
}
export function dismiss(id: number) { stop(id); clocks.delete(id); items = items.filter((t) => t.id !== id); emit(); }
/** Drops every message: on logging out, and between tests. */
export function clearToasts() { [...clocks.keys()].forEach(stop); clocks.clear(); items = []; emit(); }
