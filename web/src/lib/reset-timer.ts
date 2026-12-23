// For "a reset time passes while the page is open": read the figures again and draw once more, so a reset text,
// "used up" sentence or goal line that is no longer true goes away. Figures that arrive with a reset already past are read
// again too, once for each reset time. Shared by the top bar and the Loop page.
import { useEffect, useRef, useState } from 'react';

/** How long after a read that did not work it is tried again, when the page is not looked at sooner. */
const AGAIN_MS = 60_000;

/** `reload` gives back whether the read worked. */
export function useRedrawAt(times: readonly (number | null | undefined)[], reload: () => Promise<boolean>): void {
  const [, setTick] = useState(0);
  // Asks for the read that a passed reset calls for.
  const read = useRef<(reset: number) => void>(() => {});
  // The reset times a read was already asked for, so a server that keeps sending a past one is not asked again and again.
  const asked = useRef(new Set<number>());
  // The effect depends on the numbers, not on the array, so a new array with the same values does not restart the timer.
  const key = times.map((x) => (typeof x === 'number' ? x : '')).join(',');

  // The reads. This is apart from the timer below, so new figures do not forget a read that is under way or still owed.
  useEffect(() => {
    let gone = false;
    let busy = false;
    let failed = false;
    let began = 0;
    let owed = false; // another read is wanted after the one under way
    let id: ReturnType<typeof setTimeout> | undefined;
    async function go() {
      clearTimeout(id);
      busy = true;
      failed = false;
      owed = false;
      began = Date.now();
      const worked = await reload();
      if (gone) return;
      busy = false;
      if (!worked) {
        failed = true;
        id = setTimeout(go, AGAIN_MS);
      } else if (owed) void go();
    }
    read.current = (reset) => {
      if (!busy) void go();
      else if (reset > began) owed = true; // the read under way may have been answered before this reset
    };
    const retry = () => { if (failed && !busy) void go(); };
    const shown = () => { if (document.visibilityState === 'visible') retry(); };
    document.addEventListener('visibilitychange', shown);
    window.addEventListener('focus', retry);
    return () => {
      gone = true;
      clearTimeout(id);
      document.removeEventListener('visibilitychange', shown);
      window.removeEventListener('focus', retry);
    };
  }, [reload]);

  useEffect(() => {
    const resets = key.split(',').filter((x) => x !== '').map(Number).sort((a, b) => a - b);
    const after = (t: number) => resets.find((r) => r > t);
    const opened = Date.now();
    // Notes every reset up to `now` as asked for, and gives back those that were not yet.
    const take = (now: number) => {
      const fresh = resets.filter((r) => r <= now && !asked.current.has(r));
      for (const r of fresh) asked.current.add(r);
      return fresh;
    };
    // The figures arrived with a reset already past: one read, however many there are. It is owed even if a read is
    // under way, because that one may be the very answer that brought them.
    if (take(opened).length > 0) {
      read.current(Infinity);
      setTick((n) => n + 1);
    }
    // The reset being waited for. It moves on when it is handled, so each one is handled once.
    let waiting = after(opened);
    if (waiting === undefined) return;
    let id: ReturnType<typeof setTimeout> | undefined;
    // The delay is capped: a larger one would make setTimeout fire at once.
    const arm = (at: number) => {
      clearTimeout(id);
      id = setTimeout(look, Math.min(at - Date.now(), 2_147_483_647));
    };
    // Looks at the time: handles the reset if it has passed, and sets the timer for the one now waited for.
    function look() {
      if (waiting === undefined) return;
      const now = Date.now();
      if (now >= waiting) {
        const passed = resets.filter((r) => r <= now).at(-1)!;
        waiting = after(now);
        take(now);
        read.current(passed);
        setTick((n) => n + 1);
      }
      if (waiting === undefined) clearTimeout(id);
      else arm(waiting);
    }
    // A sleeping computer or a hidden tab can hold the timer back, so the time is also looked at on return.
    const shown = () => { if (document.visibilityState === 'visible') look(); };
    document.addEventListener('visibilitychange', shown);
    window.addEventListener('focus', look);
    arm(waiting);
    return () => {
      clearTimeout(id);
      document.removeEventListener('visibilitychange', shown);
      window.removeEventListener('focus', look);
    };
  }, [key, reload]);
}
