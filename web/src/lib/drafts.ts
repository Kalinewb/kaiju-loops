// What was typed in the Idea and Feedback panels and in the Ask box on Now and not yet sent, kept per device in
// localStorage (like the chosen project), so closing a panel or opening another screen loses nothing. UX: what a person has put in is never thrown away (Postel, Peak-End).
// When storage is blocked, full or holds something unreadable, an open panel or box still keeps what is typed while it is open.
// Whether a send is on its way, why the last one failed, and what was said about one accepted after its panel was closed
// and another opened, is kept in memory only: it outlives the panel that started the send, and a page loaded again never
// starts with a button that is stuck.
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { bothWords } from './api.ts';

export const IDEA_DRAFT_KEY = 'vibmngr-draft-idea';
export const FEEDBACK_DRAFT_KEY = 'vibmngr-draft-feedback';
export const ASK_DRAFT_KEY = 'vibmngr-draft-ask';

/** `project` is null until the person picks one in the panel. */
export interface IdeaDraft { text: string; project: string | null }
/** `verdict` and `about` are null until the person picks one. */
export interface FeedbackDraft { verdict: 'good' | 'bad' | null; about: 'last' | 'task' | 'screen' | null; picked: string; taskId: string; note: string }
/** `back` is the words of an idea taken back while the input held others; they wait under the input. */
export interface AskDraft { text: string; back: string }

interface OpenPanel<T> { current: () => T; put: (draft: T, restored: boolean) => void }

/** What is said about an accepted send. It holds both wordings where the server gave both, so the one shown follows the mode. */
export interface Sentence { plain: string; tech?: string }

/** `said` is the sentence of an accepted send, for an open panel that did not send it. */
interface Sending { busy: boolean; problem: ReturnType<typeof bothWords> | null; said: Sentence | null }
const IDLE: Sending = { busy: false, problem: null, said: null };
const forgets: (() => void)[] = [];
/** Forgets every send on its way and every failure, as loading the page again does. For tests. */
export const forgetSends = () => forgets.forEach((forget) => forget());

/** One box's send: at most one is on its way, whichever panel started it. `panels` are the box's open ones. */
function sender(panels: ReadonlySet<unknown>) {
  let state = IDLE;
  const listeners = new Set<() => void>();
  const set = (next: Sending) => { state = next; listeners.forEach((l) => l()); };
  forgets.push(() => set(IDLE));
  return {
    state: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    /** The person has pressed Send again, so why the last one failed no longer stands. */
    dismiss() { if (state.problem !== null) set({ ...state, problem: null }); },
    /** The person has moved on from the sentence of the accepted send. */
    hush() { if (state.said !== null) set({ ...state, said: null }); },
    /** `job` sends, and resolves with the sentence about what was accepted. */
    async run(job: () => Promise<Sentence | void>, explain: (x: unknown) => NonNullable<Sending['problem']>) {
      if (state.busy) return; // also a second press before the button is drawn as off
      const mine: Sending = { ...IDLE, busy: true };
      set(mine);
      const from = [...panels].at(-1);
      let problem: Sending['problem'] = null;
      let sentence: Sentence | void = undefined;
      try { sentence = await job(); } catch (x) { problem = explain(x); }
      // The panel that sent says it itself; another one that is open now is told here.
      const said = sentence && [...panels].some((p) => p !== from) ? sentence : null;
      if (state === mine) set({ busy: false, problem, said }); // not after it was forgotten
    },
  };
}

/** The words typed since follow the sent ones; nothing is repeated when they already start with them. */
function joined(sent: string, now: string, between: string): string {
  if (!now.trim()) return sent;
  if (!sent.trim() || now === sent || (now.startsWith(sent) && /^\s/.test(now.slice(sent.length)))) return now;
  return sent + between + now;
}

function draftBox<T extends object>(key: string, empty: T, read: (stored: Record<string, unknown>) => T, words: (draft: T) => string, merge: (sent: T, now: T) => T) {
  const panels = new Set<OpenPanel<T>>();
  const load = (): T => {
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
      return stored && typeof stored === 'object' ? read(stored as Record<string, unknown>) : empty;
    } catch { return empty; }
  };
  const remove = () => { try { localStorage.removeItem(key); } catch { /* nothing can be kept, so nothing is left */ } };
  const save = (draft: T) => {
    if (Object.entries(empty).every(([k, v]) => draft[k as keyof T] === v)) { remove(); return; }
    // A draft that cannot be written must not leave an older one behind to come back later.
    try { localStorage.setItem(key, JSON.stringify(draft)); } catch { remove(); }
  };
  const sending = sender(panels);
  return {
    empty, load, save, sending,
    open(panel: OpenPanel<T>) { panels.add(panel); return () => { panels.delete(panel); sending.hush(); }; },
    /** The server took this. The draft is emptied, unless other words were typed while it was being sent. */
    sent(draft: T) {
      const now = [...panels].at(-1)?.current() ?? load();
      if (words(now) !== words(draft)) return;
      remove();
      panels.forEach((p) => p.put(empty, false));
    },
    /** Undo: what was sent is back, in the open panel or for the next one. Newer words and choices stay. */
    restore(draft: T) {
      sending.hush();
      if (!panels.size) save(merge(draft, load()));
      panels.forEach((p) => p.put(merge(draft, p.current()), true));
    },
  };
}

const string = (x: unknown) => (typeof x === 'string' ? x : '');
const oneOf = <T extends string>(x: unknown, all: readonly T[]) => all.find((a) => a === x) ?? null;

export const ideaDraft = draftBox<IdeaDraft>(
  IDEA_DRAFT_KEY,
  { text: '', project: null },
  (s) => ({ text: string(s.text), project: string(s.project) || null }),
  (d) => d.text,
  (sent, now) => ({ text: joined(sent.text, now.text, '\n'), project: now.project ?? sent.project }),
);

export const feedbackDraft = draftBox<FeedbackDraft>(
  FEEDBACK_DRAFT_KEY,
  { verdict: null, about: null, picked: '', taskId: '', note: '' },
  (s) => ({ verdict: oneOf(s.verdict, ['good', 'bad']), about: oneOf(s.about, ['last', 'task', 'screen']), picked: string(s.picked), taskId: string(s.taskId), note: string(s.note) }),
  (d) => d.note,
  (sent, now) => ({
    verdict: now.verdict ?? sent.verdict, about: now.about ?? sent.about,
    picked: now.picked || sent.picked, taskId: now.taskId || sent.taskId,
    note: joined(sent.note, now.note, ' '),
  }),
);

export const askDraft = draftBox<AskDraft>(
  ASK_DRAFT_KEY,
  { text: '', back: '' },
  (s) => ({ text: string(s.text), back: string(s.back) }),
  (d) => d.text,
  // Words in the input stay and the idea's words wait under it, replacing earlier ones; an empty input takes them.
  (sent, now) => (now.text.trim() ? { text: now.text, back: sent.text } : { text: sent.text, back: '' }),
);

/** An open panel's draft: it starts from what was kept and is written on every change. `onRestored` runs after Undo. */
export function useDraft<T extends object>(box: ReturnType<typeof draftBox<T>>, onRestored: () => void): [T, (change: Partial<T>) => void] {
  const [draft, setDraft] = useState(box.load);
  // The newest draft, also between a change and the next drawing.
  const latest = useRef(draft);
  const restored = useRef(onRestored);
  restored.current = onRestored;
  const change = (part: Partial<T>) => { box.sending.hush(); latest.current = { ...latest.current, ...part }; setDraft(latest.current); box.save(latest.current); };
  useLayoutEffect(() => box.open({
    current: () => latest.current,
    put: (next, undone) => { latest.current = next; setDraft(next); box.save(next); if (undone) restored.current(); },
  }), [box]);
  return [draft, change];
}

/** Whether a send of this box is on its way, why the last one failed, what to say about an accepted one, and the way to send. */
export function useSend<T extends object>(box: ReturnType<typeof draftBox<T>>) {
  const state = useSyncExternalStore(box.sending.subscribe, box.sending.state, box.sending.state);
  return { ...state, send: box.sending.run };
}
