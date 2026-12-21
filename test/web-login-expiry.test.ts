// What happens when the login runs out (web/src/lib/login-expiry.ts): the login screen comes up over the app, and the
// hidden screens' keys stay quiet while typing in the login form still works.
import test from 'node:test';
import assert from 'node:assert/strict';
import { afterUnauthorized, keysOnlyForLogin } from '../web/src/lib/login-expiry.ts';
import type { AppState } from '../web/src/lib/login-expiry.ts';

test('a 401 keeps the screens of someone using the app, and sends anyone else to the login screen', () => {
  const expected: Record<AppState, AppState> = { loading: 'out', in: 'expired', out: 'out', offline: 'out', expired: 'expired' };
  for (const [state, want] of Object.entries(expected)) assert.equal(afterUnauthorized(state as AppState), want, state);
});

const key = () => new Event('keydown', { cancelable: true, bubbles: true });

test('while logged out, later keydown listeners (bubble or capture) never run and the key is not prevented', () => {
  const target = new EventTarget();
  keysOnlyForLogin(target, () => true);
  let later = 0;
  target.addEventListener('keydown', () => { later++; });
  target.addEventListener('keydown', () => { later++; }, true);
  const e = key();
  target.dispatchEvent(e);
  assert.equal(later, 0);
  assert.equal(e.defaultPrevented, false);
});

test('while logged in, later listeners run', () => {
  const target = new EventTarget();
  keysOnlyForLogin(target, () => false);
  let bubble = 0, capture = 0;
  target.addEventListener('keydown', () => { bubble++; });
  target.addEventListener('keydown', () => { capture++; }, true);
  target.dispatchEvent(key());
  assert.equal(bubble, 1);
  assert.equal(capture, 1);
});

test('the answer is read at every key, not once', () => {
  const target = new EventTarget();
  let out = false, reads = 0, ran = 0;
  keysOnlyForLogin(target, () => { reads++; return out; });
  target.addEventListener('keydown', () => { ran++; });
  target.dispatchEvent(key());
  out = true;
  target.dispatchEvent(key());
  out = false;
  target.dispatchEvent(key());
  assert.equal(reads, 3);
  assert.equal(ran, 2);
});

test('the returned function removes the hold', () => {
  // Browsers take a boolean `capture` in removeEventListener; Node's EventTarget only reads an options object.
  const real = new EventTarget();
  const target = {
    addEventListener: real.addEventListener.bind(real),
    removeEventListener: (type: string, l: (e: Event) => void, capture: boolean) => real.removeEventListener(type, l, { capture }),
    dispatchEvent: real.dispatchEvent.bind(real),
  };
  const stop = keysOnlyForLogin(target, () => true);
  let ran = 0;
  target.addEventListener('keydown', () => { ran++; });
  target.dispatchEvent(key());
  assert.equal(ran, 0);
  stop();
  target.dispatchEvent(key());
  assert.equal(ran, 1);
});
