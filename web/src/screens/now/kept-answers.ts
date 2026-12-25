// What was typed on the "Needs you" cards, kept per device in localStorage under one key, so leaving Now, changing the
// project or loading the page again loses nothing. UX: unfinished work is kept (Zeigarnik), and whatever the storage
// holds is read with care (Postel). When it is blocked or full, a text is still held by the page while it is open.
export const KEPT_ANSWERS_KEY = 'vibmngr-draft-answers';
const KEPT_MAX = 20; // the newest ones, so the texts of old questions do not pile up

/** The typed texts by question id, the one changed last at the end. */
export type KeptAnswers = ReadonlyMap<string, string>;

const isPair = (x: unknown): x is [string, string] => Array.isArray(x) && x.length === 2 && x.every((v) => typeof v === 'string');

/** What was kept. Anything unreadable or of another shape counts as nothing kept. */
export function readAnswers(): KeptAnswers {
  try {
    // Stored as pairs: an object would put ids made of digits first and so lose which text is the newest.
    const stored: unknown = JSON.parse(localStorage.getItem(KEPT_ANSWERS_KEY) ?? '[]');
    if (Array.isArray(stored) && stored.every(isPair)) return new Map(stored);
  } catch { /* nothing kept */ }
  return new Map();
}

/** The texts with this question's one changed, which makes it the newest. */
export function withAnswer(all: KeptAnswers, id: string, text: string): KeptAnswers {
  const next = new Map(all);
  next.delete(id);
  return next.set(id, text);
}

/** Writes the newest texts that are more than spaces; with none the key is removed. */
export function writeAnswers(all: KeptAnswers): void {
  const kept = [...all].filter(([, text]) => text.trim()).slice(-KEPT_MAX);
  try {
    if (kept.length) {
      localStorage.setItem(KEPT_ANSWERS_KEY, JSON.stringify(kept));
      return;
    }
  } catch { /* full or blocked: an older copy must not come back later, so it is removed below */ }
  try { localStorage.removeItem(KEPT_ANSWERS_KEY); } catch { /* nothing can be kept, so nothing is left */ }
}
