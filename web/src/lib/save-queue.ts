// Saving a choice the moment it is made: saves go to the server one after another, the newest choice shows at once, and
// the answer is read again once, after the last save. The queue outlives the screen that made it, so a save still on its
// way is there when the person comes back, and a saved choice stays shown until it has been read back.
// UX: Visibility of system status; Doherty threshold; Zeigarnik effect.
import { useSyncExternalStore } from 'react';
import { tellRefusal } from './tell.ts';

/** What a refused save does to a later choice that is already shown: go back to the stored value, or keep the later one. */
export type AfterRefusal = 'show_stored' | 'keep_later';

// A queue holds a choice that is not yet read back: from the first choice until the answer has been read after the last
// accepted save (or, with nothing accepted, until the last save is refused).
interface Queue {
  // The newest choice as it is shown: every later one is shown built on it. Saves go one after another. Under
  // 'show_stored' each save is made again when its turn comes, so it may differ from what was shown when the choice was
  // made; the newest one then shows what is sent. A refused save sets this back to null (under 'keep_later' only when it
  // was the last), and then `accepted` shows, or the stored value.
  newest: unknown;
  // How many choices were made, to know whether one is still the newest.
  made: number;
  // The last value the server accepted, until a read begun after that save has worked. Null: none.
  accepted: unknown;
  // The same value, kept after it was read back: a choice made before it was accepted is still built on it.
  latest: unknown;
  // How many saves the server accepted: a read that was asked for before the latest one says nothing about it.
  accepts: number;
  pending: number;
  // The read after an accepted save failed: the value stays shown, but nothing is being saved.
  unread: boolean;
  last: Promise<void>;
}
const queues = new Map<string, Queue>();
// The stored value of each key as a screen last showed it, or the last accepted one once that has been read back. A button
// that outlived its render (Undo in a message) must not start from the older value that render held.
const storedNow = new Map<string, unknown>();
const subs = new Set<() => void>();
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
// A queue changes in place: this count is what makes the screen follow it.
let changes = 0;
const changed = () => { changes++; subs.forEach((f) => f()); };
const count = () => changes;

/** For tests: forget every queue. A save still waiting is not sent, and an answer that arrives later changes nothing. */
export function clearSaveQueues() { queues.clear(); storedNow.clear(); changed(); }

/**
 * `key` names what is saved and for whom: the same key goes on with the same queue, on whichever screen it is shown.
 * `stored` is the value in the answer read last (undefined until there is one), and `reload` reads that answer again,
 * also when the screen is gone, and resolves once it has, with false when that failed. `onNextGoodRead` calls back after
 * the next read begun from then on that works, so a failed read is not the end of the wait. `value` is what to show.
 * `save` takes `next`, which makes the new value from the one before, and what sends it; it may be called from an earlier
 * render, or after the screen is gone. What `next` makes from the value shown is shown at once. Under 'show_stored' the
 * choices build on each other, so what is sent is made again when its turn comes: `next` on the last value the server
 * accepted since the choice was made, or, when there is none, on the one known when it was made (the last accepted, else
 * the stored one), never on one still on its way. `next` therefore runs twice and must only depend on the value given.
 * Under 'keep_later' the value shown is the one sent. A `send` that
 * throws is told to the person, or to `refused` when the caller says it itself, and the value goes back as `afterRefusal`
 * says: to the last one the server accepted, else to the stored one.
 */
export function useSaveQueue<T>(key: string, stored: T | undefined, reload: () => void | Promise<boolean | void>, afterRefusal: AfterRefusal, onNextGoodRead?: (heard: () => void) => void) {
  useSyncExternalStore(subscribe, count, count);
  const shown = queues.get(key);
  if (stored !== undefined) storedNow.set(key, stored);

  // Only call once there is a stored value: a choice is made from what is on the screen.
  const save = (next: (base: T) => T, send: (value: T) => Promise<void>, refused: (x: unknown) => void = tellRefusal) => {
    const current = (storedNow.get(key) as T | undefined) ?? stored!;
    const queue: Queue = queues.get(key) ?? { newest: null, made: 0, accepted: null, latest: null, accepts: 0, pending: 0, unread: false, last: Promise.resolve() };
    queues.set(key, queue);
    const value = next((queue.newest as T | null) ?? (queue.accepted as T | null) ?? current);
    queue.newest = value;
    const mine = ++queue.made;
    const known = (queue.accepted as T | null) ?? current;
    const acceptsThen = queue.accepts;
    queue.pending++;
    const forgotten = () => queues.get(key) !== queue;
    // A read asked for when `accepts` saves had been accepted has worked: the stored value holds them all.
    const readBack = (accepts: number) => {
      if (forgotten() || queue.accepts !== accepts) return;
      // With no screen to show what was read, the accepted value is the best known one.
      if (queue.latest !== null) storedNow.set(key, queue.latest);
      queue.accepted = null;
      if (queue.pending === 0) queues.delete(key);
      changed();
    };
    queue.last = queue.last.then(async () => {
      if (forgotten()) return;
      try {
        let sent = value;
        if (afterRefusal === 'show_stored') {
          sent = next(queue.accepts > acceptsThen ? (queue.latest as T) : known);
          // Not when a later choice was made, or a refusal has taken this one off the screen.
          if (queue.made === mine && queue.newest !== null) { queue.newest = sent; changed(); }
        }
        await send(sent);
        if (forgotten()) return;
        queue.accepted = queue.latest = sent;
        queue.unread = false;
        const accepts = ++queue.accepts;
        onNextGoodRead?.(() => readBack(accepts));
      } catch (x) {
        if (forgotten()) return;
        if (afterRefusal === 'show_stored' || queue.pending === 1) queue.newest = null;
        refused(x);
      }
      queue.pending--;
      if (queue.pending === 0) {
        // Once the answer has been read again it is the truth, whether or not a screen shows this queue.
        const accepts = queue.accepts;
        void Promise.resolve(reload()).then((worked) => {
          if (worked !== false) return readBack(accepts);
          if (forgotten() || queue.pending > 0) return;
          queue.unread = true;
          changed();
        });
        // Refused and nothing accepted, so there is no choice of its own left to show while the answer is read.
        if (queue.newest === null && queue.accepted === null) queues.delete(key);
      }
      changed();
    });
    changed();
  };

  const value = (shown?.newest as T | null | undefined) ?? (shown?.accepted as T | null | undefined) ?? stored;
  return { value, saving: shown !== undefined && (shown.pending > 0 || !shown.unread), save };
}
