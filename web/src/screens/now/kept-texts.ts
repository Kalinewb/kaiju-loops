// What was typed on Now and not yet taken (answers on the "Needs you" cards, hints in a task's panel), kept per device in
// localStorage, one key for each of the two, so leaving, changing the project or loading the page again loses nothing.
// UX: unfinished work is kept (Zeigarnik), and whatever the storage holds is read with care (Postel). When it is blocked
// or full, a text is still held by the page while it is open.
const KEPT_MAX = 20; // the newest ones, so old texts do not pile up

/** The typed texts by id, the one changed last at the end. */
export type KeptTexts = ReadonlyMap<string, string>;

const isPair = (x: unknown): x is [string, string] => Array.isArray(x) && x.length === 2 && x.every((v) => typeof v === 'string');

/** The texts with this id's one changed, which makes it the newest. */
export function withText(all: KeptTexts, id: string, text: string): KeptTexts {
  const next = new Map(all);
  next.delete(id);
  return next.set(id, text);
}

/** The reading and writing of the texts stored under `key`. */
export function keptTexts(key: string) {
  return {
    /** What was kept. Anything unreadable or of another shape counts as nothing kept. */
    read(): KeptTexts {
      try {
        // Stored as pairs: an object would put ids made of digits first and so lose which text is the newest.
        const stored: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
        if (Array.isArray(stored) && stored.every(isPair)) return new Map(stored);
      } catch { /* nothing kept */ }
      return new Map();
    },
    /** Writes the newest texts that are more than spaces; with none the key is removed. */
    write(all: KeptTexts): void {
      const kept = [...all].filter(([, text]) => text.trim()).slice(-KEPT_MAX);
      try {
        if (kept.length) {
          localStorage.setItem(key, JSON.stringify(kept));
          return;
        }
      } catch { /* full or blocked: an older copy must not come back later, so it is removed below */ }
      try { localStorage.removeItem(key); } catch { /* nothing can be kept, so nothing is left */ }
    },
  };
}
