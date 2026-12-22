// sleep() in the runner: it ends at once for a signal that has already aborted, ends early when aborted during the
// wait, waits out the time with no signal, and leaves no listener behind.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sleep } from '../runner/process.ts';

const guard = (ms: number) => new Promise<string>((r) => { const t = setTimeout(() => r('guard'), ms); t.unref?.(); });
const race = (p: Promise<void>) => Promise.race([p.then(() => 'sleep'), guard(2000)]);

test('sleep ends at once when the signal has already aborted', async () => {
  assert.equal(await race(sleep(30_000, AbortSignal.abort())), 'sleep');
});

test('sleep ends early when the signal aborts during the wait', async () => {
  const c = new AbortController();
  setTimeout(() => c.abort(), 20);
  assert.equal(await race(sleep(30_000, c.signal)), 'sleep');
});

test('sleep with no signal resolves after the time', async () => {
  const start = performance.now();
  await sleep(30);
  assert.ok(performance.now() - start >= 25);
});

test('after an aborted wait sleep leaves no abort listener on the signal', async () => {
  const c = new AbortController();
  let calls = 0;
  const orig = c.signal.removeEventListener.bind(c.signal);
  const removed: string[] = [];
  c.signal.removeEventListener = ((type: string, ...rest: unknown[]) => { removed.push(type); return (orig as (...a: unknown[]) => void)(type, ...rest); }) as typeof c.signal.removeEventListener;
  const p = sleep(30_000, c.signal);
  c.abort();
  await p;
  assert.ok(removed.includes('abort'));
  c.signal.addEventListener('abort', () => { calls++; });
  assert.doesNotThrow(() => c.abort());
  assert.equal(calls, 0);
});
