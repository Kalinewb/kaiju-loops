// Reaching the server: which screen the app starts on, and whether the connection is lost right now.

export type StartState = 'in' | 'out' | 'offline';

const WAIT_MS = 15_000; // a request that has had no answer for this long counts as unanswered
const RETRY_MS = 5_000;

function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error('No answer')), ms); })])
    .finally(() => clearTimeout(timer));
}

/** Only the server itself can say you are logged out. No answer, or one that makes no sense, is "offline". */
export async function startState(authStatus: () => Promise<{ loggedIn: boolean } | null>, waitMs = WAIT_MS): Promise<StartState> {
  try {
    const s = await within(authStatus(), waitMs);
    if (typeof s?.loggedIn !== 'boolean') return 'offline';
    return s.loggedIn ? 'in' : 'out';
  } catch (e) {
    return (e as { status?: number } | null)?.status === 401 ? 'out' : 'offline';
  }
}

let lost = false;
const subs = new Set<() => void>();

/** Every request reports here whether it reached the server. */
export const connection = {
  lost: () => lost,
  subscribe: (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; },
  report: (reached: boolean) => { if (lost !== reached) return; lost = !reached; subs.forEach((f) => f()); },
};

/** While the connection is lost, asks again every few seconds, so the warning goes away by itself. Returns a stop function. */
export function retryWhileLost(probe: () => Promise<unknown>, everyMs = RETRY_MS, waitMs = WAIT_MS): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined, stopped = false;
  const plan = () => {
    if (stopped || timer !== undefined || !lost) return;
    timer = setTimeout(async () => {
      if (stopped || !lost) { timer = undefined; return; } // the server was reached while this one waited: no more asking
      await within(probe(), waitMs).catch(() => {});
      timer = undefined; plan();
    }, everyMs);
  };
  const unsubscribe = connection.subscribe(plan);
  plan();
  return () => { stopped = true; clearTimeout(timer); unsubscribe(); };
}
