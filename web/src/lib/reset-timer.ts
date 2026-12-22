// One timer for "a reset time passes while the page is open": read the figures again and draw once more, so a reset text,
// "used up" sentence or goal line that is no longer true goes away. Shared by the top bar and the Loop page.
import { useEffect, useState } from 'react';

export function useRedrawAt(times: readonly (number | null | undefined)[], reload: () => void): void {
  const [, setTick] = useState(0);
  // The effect depends on the numbers, not on the array, so a new array with the same values does not restart the timer.
  const key = times.map((x) => (typeof x === 'number' ? x : '')).join(',');
  useEffect(() => {
    const t = Date.now();
    const next = key.split(',').filter((x) => x !== '').map(Number).filter((r) => r > t).sort((a, b) => a - b)[0];
    if (next === undefined) return;
    // The delay is capped: a larger one would make setTimeout fire at once.
    const id = setTimeout(() => { reload(); setTick((n) => n + 1); }, Math.min(next - t, 2_147_483_647));
    return () => clearTimeout(id);
  }, [key, reload]);
}
