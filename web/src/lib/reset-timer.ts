// For "a reset time passes while the page is open": read the figures again and draw once more, so a reset text,
// "used up" sentence or goal line that is no longer true goes away. Shared by the top bar and the Loop page.
import { useEffect, useState } from 'react';

export function useRedrawAt(times: readonly (number | null | undefined)[], reload: () => void): void {
  const [, setTick] = useState(0);
  // The effect depends on the numbers, not on the array, so a new array with the same values does not restart the timer.
  const key = times.map((x) => (typeof x === 'number' ? x : '')).join(',');
  useEffect(() => {
    const resets = key.split(',').filter((x) => x !== '').map(Number).sort((a, b) => a - b);
    const after = (t: number) => resets.find((r) => r > t);
    // The reset being waited for. It moves on when it is handled, so each one is handled once.
    let waiting = after(Date.now());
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
        waiting = after(now);
        reload();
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
