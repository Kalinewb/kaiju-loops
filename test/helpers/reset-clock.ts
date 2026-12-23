// A helper for screen tests, not a test: lets a reset time pass while a page is open, without waiting for it.
import { act } from 'react';
import type { TestContext } from 'node:test';

/** A timer of this length or longer is held. Shorter ones run as usual: the settler, the app and React need them. */
const HELD_FROM_MS = 60_000;
/** How far past the reset the clock goes, so a timer that was set a moment after its delay was counted is due too. */
const PAST_MS = 60_000;

/**
 * Call it before the page is drawn. From then on a setTimeout of a minute or more is not started, only remembered.
 * `pass(resetsAt)` moves Date.now() past `resetsAt` and runs, inside act(), the remembered timers that are due and were
 * not cleared. Follow it with `settle()`. Everything is put back when the test ends.
 */
export function resetClock(t: TestContext): { pass: (resetsAt: number) => Promise<void> } {
  const realNow = Date.now;
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  let ahead = 0;
  const held = new Map<object, { at: number; run: () => void }>();

  Date.now = () => realNow() + ahead;
  globalThis.setTimeout = ((run: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (!(ms !== undefined && ms >= HELD_FROM_MS)) return realSet(run, ms, ...args);
    // No real timer stands behind the handle, so there is nothing that could keep the process alive.
    const handle = { ref() { return this; }, unref() { return this; } };
    held.set(handle, { at: Date.now() + ms, run: () => run(...args) });
    return handle;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((handle: Parameters<typeof clearTimeout>[0]) => {
    if (!held.delete(handle as object)) realClear(handle);
  }) as typeof clearTimeout;
  t.after(() => {
    Date.now = realNow;
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
    held.clear();
  });

  return {
    async pass(resetsAt) {
      ahead = resetsAt + PAST_MS - realNow();
      const due = [...held].filter(([, timer]) => timer.at <= Date.now()).sort(([, a], [, b]) => a.at - b.at);
      await act(async () => {
        // An earlier one of these may have cleared a later one, so each is asked for again before it runs.
        for (const [handle, timer] of due) if (held.delete(handle)) timer.run();
      });
    },
  };
}
