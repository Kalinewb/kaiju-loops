// Saving a choice the moment it is made: saves go to the server one after another, the newest choice shows at once, and
// the answer is read again once, after the last save. UX: Visibility of system status; Doherty threshold.
import { useRef, useState } from 'react';
import { tellRefusal } from './tell.ts';

/** What a refused save does to a later choice that is already shown: go back to the stored value, or keep the later one. */
export type AfterRefusal = 'show_stored' | 'keep_later';

/**
 * `stored` is the value in the answer read last (undefined until there is one), `refreshing` says that answer is being
 * read again, and `reload` reads it again. `value` is what to show. `save` takes the new value, made from the newest one,
 * and what sends it; a `send` that throws is told to the person and the value goes back as `afterRefusal` says.
 */
export function useSaveQueue<T>(stored: T | undefined, refreshing: boolean, reload: () => void, afterRefusal: AfterRefusal) {
  // The newest value: the stored one plus every choice already sent and not yet refused. A ref, so a second choice before
  // the first save comes back is built on the first. Saves go one after another, so the last one the server gets holds all.
  const newest = useRef<T | null>(null);
  const pending = useRef(0);
  // Refs do not draw again: this count is what makes the screen follow a save.
  const [, setSaves] = useState(0);
  const queue = useRef<Promise<void>>(Promise.resolve());
  // Nothing is being saved and the stored answer has been read again: the stored answer is the truth once more.
  if (pending.current === 0 && !refreshing) newest.current = null;

  // Only call once there is a stored value: a choice is made from what is on the screen.
  const save = (next: (base: T) => T, send: (value: T) => Promise<void>) => {
    const value = next(newest.current ?? stored!);
    newest.current = value;
    pending.current++;
    setSaves(pending.current);
    queue.current = queue.current.then(async () => {
      try {
        await send(value);
      } catch (x) {
        if (afterRefusal === 'show_stored' || pending.current === 1) newest.current = null;
        tellRefusal(x);
      }
      pending.current--;
      setSaves(pending.current);
      if (pending.current === 0) reload();
    });
  };

  return { value: newest.current ?? stored, saving: newest.current !== null || pending.current > 0, save };
}
