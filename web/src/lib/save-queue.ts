// Saving a choice the moment it is made: saves go to the server one after another, the newest choice shows at once, and
// the answer is read again once, after the last save. The queue outlives the screen that made it, so a save still on its
// way is there when the person comes back. UX: Visibility of system status; Doherty threshold; Zeigarnik effect.
import { useSyncExternalStore } from 'react';
import { tellRefusal } from './tell.ts';

/** What a refused save does to a later choice that is already shown: go back to the stored value, or keep the later one. */
export type AfterRefusal = 'show_stored' | 'keep_later';

// A queue holds a choice that is still being saved: from the first choice until the answer has been read again.
interface Queue {
  // The newest value: the stored one plus every choice already sent and not yet refused. A second choice before the first
  // save comes back is built on it. Null: show the stored one. Saves go one after another, so the last holds all.
  newest: unknown;
  pending: number;
  last: Promise<void>;
}
const queues = new Map<string, Queue>();
const subs = new Set<() => void>();
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
// A queue changes in place: this count is what makes the screen follow it.
let changes = 0;
const changed = () => { changes++; subs.forEach((f) => f()); };
const count = () => changes;

/** For tests: forget every queue. A save still waiting is not sent, and an answer that arrives later changes nothing. */
export function clearSaveQueues() { queues.clear(); changed(); }

/**
 * `key` names what is saved and for whom: the same key goes on with the same queue, on whichever screen it is shown.
 * `stored` is the value in the answer read last (undefined until there is one), and `reload` reads that answer again,
 * also when the screen is gone, and resolves once it has. `value` is what to show. `save` takes the new
 * value, made from the newest one, and what sends it; a `send` that throws is told to the person and the value goes back
 * as `afterRefusal` says.
 */
export function useSaveQueue<T>(key: string, stored: T | undefined, reload: () => void | Promise<void>, afterRefusal: AfterRefusal) {
  useSyncExternalStore(subscribe, count, count);
  const shown = queues.get(key);

  // Only call once there is a stored value: a choice is made from what is on the screen.
  const save = (next: (base: T) => T, send: (value: T) => Promise<void>) => {
    const queue = queues.get(key) ?? { newest: null, pending: 0, last: Promise.resolve() };
    queues.set(key, queue);
    const value = next((queue.newest as T | null) ?? stored!);
    queue.newest = value;
    queue.pending++;
    const forgotten = () => queues.get(key) !== queue;
    queue.last = queue.last.then(async () => {
      if (forgotten()) return;
      try {
        await send(value);
        if (forgotten()) return;
      } catch (x) {
        if (forgotten()) return;
        if (afterRefusal === 'show_stored' || queue.pending === 1) queue.newest = null;
        tellRefusal(x);
      }
      queue.pending--;
      if (queue.pending === 0) {
        // Once the answer has been read again it is the truth, whether or not a screen shows this queue.
        void Promise.resolve(reload()).then(() => {
          if (forgotten() || queue.pending > 0) return;
          queues.delete(key);
          changed();
        });
        // Refused, so there is no choice of its own left to show while the answer is read.
        if (queue.newest === null) queues.delete(key);
      }
      changed();
    });
    changed();
  };

  return { value: (shown?.newest as T | null | undefined) ?? stored, saving: shown !== undefined, save };
}
