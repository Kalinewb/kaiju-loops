// A key in a route after the '#' is hidden also when a '?' follows the route, and on its own when the whole route is
// hidden. The lengths are tried on both sides of 8 and 20 (boundary value testing). Every value here is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { addressSecrets, redact } from '../runner/process.ts';

const BASE = 'https://gateway.invalid/';
/** 20 letters and digits in one run. */
const RUN = 'madeuprun12345678901';
/** 19 characters with a digit, in runs that are all short. */
const PIECES = 'ab12-cd34-ef56-gh78';
const SHORT_KEY = 'madeupky';
const UUID = '123e4567-e89b-42d3-a456-426614174000';

const UUID_ROUTES = [`#/key/${UUID}?v=2`, `#/v1/token/${UUID}/x?v=2&w=3`, `#v=2&/key/${UUID}?w=3`];
const WHOLE_ROUTES = [`#/key/${RUN}`, `#/v1/${RUN}/x`];
const RUN_ROUTES = [...WHOLE_ROUTES, `#/key/${RUN}?v=2`];

const hidden = (text: string, address: string): string => redact(text, addressSecrets(address));

test("a UUID in a route before a '?' is hidden, in the address and alone, and nothing else changes", () => {
  for (const route of UUID_ROUTES) {
    const address = `${BASE}${route}`;
    assert.equal(hidden(address, address), address.replace(UUID, '***'), route);
    assert.equal(hidden(`no such key: ${UUID}.`, address), 'no such key: ***.', route);
  }
});

test("before '?v=2', 19 characters after '#/key/' stay readable and 20 with a digit are hidden", () => {
  assert.equal(PIECES.length, 19);
  assert.deepEqual(addressSecrets(`${BASE}#/key/${PIECES}?v=2`), []);
  const key = `${PIECES}9`;
  const address = `${BASE}#/key/${key}?v=2`;
  assert.equal(hidden(address, address), `${BASE}#/key/***?v=2`);
  assert.equal(hidden(`the key ${key} alone`, address), 'the key *** alone');
});

test("a named value of 8 characters after a route's '?' is hidden and its name stays; 7 hide nothing", () => {
  const address = `${BASE}#/login?access_token=${SHORT_KEY}`;
  assert.equal(hidden(address, address), `${BASE}#/login?access_token=***`);
  assert.equal(hidden(`access_token ${SHORT_KEY}`, address), 'access_token ***');
  assert.deepEqual(addressSecrets(`${BASE}#/login?access_token=${SHORT_KEY.slice(1)}`), []);
});

test('a run of 20 in a route is hidden on its own too, as written, decoded and percent-encoded', () => {
  // The first letter and an '@' behind the run are percent-encoded, so the three spellings differ.
  const written = `%6D${RUN.slice(1)}%40`;
  const forms = [written, decodeURIComponent(written), encodeURIComponent(decodeURIComponent(written))];
  assert.equal(new Set(forms).size, 3);
  for (const route of RUN_ROUTES) {
    const address = `${BASE}${route}`;
    assert.equal(hidden(`no such key: ${RUN}.`, address), 'no such key: ***.', route);
    const encoded = address.replace(RUN, written);
    for (const form of forms) assert.equal(hidden(`a ${form} b`, encoded), 'a *** b', `${route} ${form}`);
  }
  for (const route of WHOLE_ROUTES) {
    assert.equal(hidden(`${BASE}${route}`, `${BASE}${route}`), `${BASE}#***`, route);
  }
});

test("a UUID after another piece, and names of models, stay readable before a '?' and after it", () => {
  for (const route of [`#/v1/${UUID}?v=2`, '#/deployments/made-up-model-4.1/v1?v=2',
    '#/chat?my-model-2024-08-06-preview=1']) {
    assert.deepEqual(addressSecrets(`${BASE}${route}`), [], route);
  }
});

test("in a part without '=' the pieces after a '?' are still judged, and so is a piece that holds a '?'", () => {
  for (const [route, key] of [
    [`#/login?next/key/${UUID}`, UUID],
    ['#/key/ab12-cd34-ef56?gh78-ij90-kl', 'ab12-cd34-ef56?gh78-ij90-kl'],
    ['#/x/sk-ab12-cd34?ef56-gh78-ij90', 'sk-ab12-cd34?ef56-gh78-ij90'],
  ] as const) {
    const address = `${BASE}${route}`;
    assert.equal(hidden(address, address), address.replace(key, '***'), route);
    assert.equal(hidden(`no such key: ${key}.`, address), 'no such key: ***.', route);
  }
});

test("without '://' none of these keys is looked for", () => {
  for (const route of [...UUID_ROUTES, ...RUN_ROUTES]) {
    assert.deepEqual(addressSecrets(`gateway.invalid/${route}`), [], route);
  }
});

test("10,000 characters of routes with a '?' end within a second, and nothing throws", () => {
  const piece = '#/key/a1?b=1&';
  const text = piece.repeat(Math.ceil(10_000 / piece.length)).slice(0, 10_000);
  for (const scheme of ['https://', '']) {
    const started = performance.now();
    assert.doesNotThrow(() => addressSecrets(`${scheme}${text}`));
    assert.ok(performance.now() - started < 1000, scheme);
  }
});
