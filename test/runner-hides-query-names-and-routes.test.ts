// A key in a gateway address is hidden when it is the name of a query part, and when it stands in a route after the '#'.
// The lengths are tried on both sides of 8 and 20 (boundary value testing). Every value here is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { addressSecrets, redact } from '../runner/process.ts';

const BASE = 'https://gateway.invalid/v1';
/** 20 letters and digits in one run. */
const RUN = 'madeuprun12345678901';
/** 20 characters that begin as keys do, in short pieces. */
const DASHED = 'sk-ab12-cd34-ef56-gh';
/** 19 characters with a digit, in runs that are all short. */
const PIECES = 'ab12-cd34-ef56-gh78';
const SHORT_KEY = 'madeupky';
const UUID = '123e4567-e89b-42d3-a456-426614174000';

const NAME_QUERIES = (key: string) => [`?${key}=1`, `?${key}=`, `?v=2&${key}=1`];
const UUID_ROUTES = [`#/key/${UUID}`, `#/v1/token/${UUID}/x`, `#v=2&/key/${UUID}`];

/** The address with its secret hidden, and the secret on its own too. */
function hides(address: string, secret: string): void {
  const secrets = addressSecrets(address);
  assert.equal(redact(address, secrets), address.replace(secret, '***'), address);
  assert.equal(redact(`the key ${secret} alone`, secrets), 'the key *** alone', address);
}

test('a key of 20 characters as the name of a query part hides the whole part, and the key on its own', () => {
  for (const key of [RUN, DASHED]) {
    assert.equal(key.length, 20);
    for (const query of NAME_QUERIES(key)) {
      const part = query.slice(query.indexOf(key));
      hides(`${BASE}${query}`, part);
      assert.equal(redact(`no such key: ${key}.`, addressSecrets(`${BASE}${query}`)), 'no such key: ***.', query);
    }
  }
});

test('with 19 characters as the name nothing is hidden', () => {
  for (const key of [RUN.slice(0, 19), DASHED.slice(0, 19)]) {
    for (const query of NAME_QUERIES(key)) assert.deepEqual(addressSecrets(`${BASE}${query}`), [], query);
  }
});

test("a value that is a secret itself stays hidden on its own when the part's name is a key too", () => {
  const value = 'otherrun123456789012';
  for (const start of ['?', '#']) {
    const address = `${BASE}${start}${RUN}=${value}`;
    const secrets = addressSecrets(address);
    assert.equal(redact(address, secrets), `${BASE}${start}***`);
    assert.equal(redact(`${value} then ${RUN}`, secrets), '*** then ***', start);
  }
});

test('a named value of 8 characters in the query is hidden and its name stays; 7 stay readable', () => {
  const secrets = addressSecrets(`${BASE}?api_key=${SHORT_KEY}`);
  assert.equal(redact(`${BASE}?api_key=${SHORT_KEY}`, secrets), `${BASE}?api_key=***`);
  assert.equal(redact(`api_key and ${SHORT_KEY}`, secrets), 'api_key and ***');
  assert.deepEqual(addressSecrets(`${BASE}?api_key=${SHORT_KEY.slice(1)}`), []);
});

test("a UUID in a route after the '#' is hidden just after a piece that names a key", () => {
  for (const route of UUID_ROUTES) hides(`${BASE}${route}`, UUID);
  hides(`${BASE}#key/${UUID}`, UUID);
});

test('a UUID after another piece, and one on its own, stay readable', () => {
  for (const route of [`#/v1/${UUID}`, `#/deployments/${UUID}`, `#/monkey/${UUID}`, `#${UUID}`, `#/${UUID}`]) {
    assert.deepEqual(addressSecrets(`${BASE}${route}`), [], route);
  }
});

test("after '#/key/' 20 characters with a digit are hidden, and 19 stay readable", () => {
  assert.equal(PIECES.length, 19);
  assert.deepEqual(addressSecrets(`${BASE}#/key/${PIECES}`), []);
  hides(`${BASE}#/key/${PIECES}x`, `${PIECES}x`);
  // A route that holds a run like a key is hidden whole, as before.
  const address = `${BASE}#/key/${RUN}`;
  assert.equal(redact(address, addressSecrets(address)), `${BASE}#***`);
});

test("a piece of a route that looks like a key is hidden, as one of the path is", () => {
  for (const route of [`#/v1/${DASHED}`, `#/v1/${DASHED}/x`, `#v=2&/a/${DASHED}`]) hides(`${BASE}${route}`, DASHED);
  assert.deepEqual(addressSecrets(`${BASE}#/v1/${DASHED.slice(0, 19)}`), []);
});

test('names of models stay readable, in a route and as the name of a query part', () => {
  for (const rest of ['#openai/deployments/made-up-model-4.1/v1', '?my-model-2024-08-06-preview=1']) {
    assert.deepEqual(addressSecrets(`https://gateway.invalid/${rest}`), [], rest);
  }
});

test("without '://' none of these keys is looked for", () => {
  const rests = [...NAME_QUERIES(RUN), ...NAME_QUERIES(DASHED), ...UUID_ROUTES];
  for (const rest of rests) assert.deepEqual(addressSecrets(`gateway.invalid/v1${rest}`), [], rest);
});

test('a percent-encoded key as a name is hidden in both spellings, with its part and on its own', () => {
  const written = 'sk%2Dab12-cd34-ef56-gh';
  assert.equal(decodeURIComponent(written), DASHED);
  for (const start of ['?', '#']) {
    const secrets = addressSecrets(`${BASE}${start}${written}=1`);
    assert.equal(redact(`a ${written}=1 b ${DASHED}=1`, secrets), 'a *** b ***', start);
    assert.equal(redact(`a ${written} b ${DASHED}`, secrets), 'a *** b ***', start);
  }
});

test('10,000 characters of named parts or of route pieces end within a second, and nothing throws', () => {
  for (const piece of ['?a1=&', '#/key/a1']) {
    const text = piece.repeat(Math.ceil(10_000 / piece.length)).slice(0, 10_000);
    for (const scheme of ['https://', '']) {
      const started = performance.now();
      assert.doesNotThrow(() => addressSecrets(`${scheme}${text}`));
      assert.ok(performance.now() - started < 1000, `${scheme}${piece}`);
    }
  }
});
