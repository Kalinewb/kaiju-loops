// Loaded with --import into the started server by server-start-wiring.test.ts: a timer of an hour or more fires every
// 100 ms, so that what happens hourly can be seen. Shorter timers are left as they are.
const real = globalThis.setInterval;
globalThis.setInterval = ((run: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
  real(run, ms !== undefined && ms >= 60 * 60_000 ? 100 : ms, ...args)) as typeof setInterval;
