// A helper for screen tests, not a test: waits for the screen to finish loading instead of sleeping a fixed time.
import { act } from 'react';
import { rereadDue } from '../../web/src/lib/api.ts';

/** Anything with the text the screen shows (a FakeNode, for example). */
type Screen = { textContent: string };

/**
 * Returns a `settle()` for a screen test. Call it after the test has put its fake `fetch` in place.
 * `settle()` resolves once no request is waiting for its answer, the app has no re-read of its lists due
 * after a save, and the screen's text has stopped changing for `quietMs`.
 * A test that keeps a request waiting on purpose says how many with `held`; those are not waited for.
 * If that has not happened after `limitMs` it fails and says what was still pending and what was shown.
 */
export function screenSettler(screen: Screen, { quietMs = 100, limitMs = 60000, pollMs = 10, held = () => 0 }: { quietMs?: number; limitMs?: number; pollMs?: number; held?: () => number } = {}) {
  let waiting = 0;
  let started = 0;
  const inner = globalThis.fetch;
  globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
    waiting++; started++;
    return Promise.resolve(inner(...args)).finally(() => { waiting--; });
  }) as typeof fetch;

  // Every look has its own act(), so the screen renders between looks and can start its next load.
  return async () => {
    const begin = Date.now();
    let lastText = screen.textContent;
    let lastStarted = started;
    let quietSince = Date.now();
    for (;;) {
      await act(async () => { await new Promise<void>((done) => setTimeout(done, pollMs)); });
      const now = Date.now();
      const text = screen.textContent;
      if (waiting > held() || rereadDue() || started !== lastStarted || text !== lastText) {
        lastText = text; lastStarted = started; quietSince = now;
      } else if (now - quietSince >= quietMs) return;
      if (now - begin > limitMs) {
        throw new Error(`The screen did not settle within ${limitMs} ms: ${waiting} request(s) still waiting. Screen showed: ${text.slice(0, 300)}`);
      }
    }
  };
}

/**
 * Waits until `shown()` gives something back (and returns it), polling the way `screenSettler` does:
 * every poll runs inside act(), so the screen gets to render between looks. The deadline is generous
 * on purpose, because a loaded machine renders slowly; a screen that really never shows it still
 * fails, only later. Pass `screen` so the failure says what was on screen instead.
 */
export async function until<T>(shown: () => T, what: string, { limitMs = 30000, pollMs = 10, screen }: { limitMs?: number; pollMs?: number; screen?: Screen } = {}): Promise<NonNullable<T>> {
  const end = Date.now() + limitMs;
  for (;;) {
    const got = shown();
    if (got) return got as NonNullable<T>;
    if (Date.now() > end) throw new Error(`never saw ${what} on screen${screen ? `: ${screen.textContent}` : ` (gave up after ${limitMs} ms)`}`);
    await act(async () => { await new Promise<void>((done) => setTimeout(done, pollMs)); });
  }
}
