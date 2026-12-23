// A key in a gateway address is hidden when it stands after the '#' as a named value, and in the path when '-' cuts it
// into short pieces: after a piece that names a key, or when it begins as keys do. The lengths are tried on both sides of
// 8 and 20 (boundary value testing). Every value here is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { addressSecrets, redact } from '../runner/process.ts';

const SCHEMES = ['http://', ''];
const SHORT_KEY = 'madeupky';
const UUID = '123e4567-e89b-42d3-a456-426614174000';
/** 19 characters with a digit, in runs that are all short. */
const PIECES = 'ab12-cd34-ef56-gh78';

/** The address with its secret hidden, and the secret on its own too. */
function hides(address: string, secret: string): void {
  const secrets = addressSecrets(address);
  assert.equal(redact(address, secrets), address.replace(secret, '***'), address);
  assert.equal(redact(`the key ${secret} alone`, secrets), 'the key *** alone', address);
}

test("a named value of 8 characters after the '#' is hidden and its name stays; 7, and other names, stay readable", () => {
  assert.equal(SHORT_KEY.length, 8);
  for (const scheme of SCHEMES) {
    for (const start of ['#api_key=', '#v=2&access_token=']) {
      hides(`${scheme}gateway.invalid/v1${start}${SHORT_KEY}`, SHORT_KEY);
      hides(`${scheme}gateway.invalid${start}${SHORT_KEY}&v=2`, SHORT_KEY);
      assert.deepEqual(addressSecrets(`${scheme}gateway.invalid/v1${start}${SHORT_KEY.slice(1)}`), [], start);
    }
    for (const name of ['monkey', 'version']) {
      assert.deepEqual(addressSecrets(`${scheme}gateway.invalid/v1#${name}=${SHORT_KEY}`), [], name);
    }
  }
});

test("a token after the '#' is hidden and its name stays; a part whose name is the key is hidden whole", () => {
  const token = 'madeuprun12345678901';
  for (const scheme of SCHEMES) hides(`${scheme}gateway.invalid/v1#v=2&part=${token}`, token);
  for (const part of [`${token}=1`, `${token}=`, `sk-${PIECES}=1`]) {
    hides(`https://gateway.invalid/v1#v=2&${part}`, part);
  }
});

test('a query and a fragment that each hold a named key are both hidden in one address', () => {
  for (const scheme of SCHEMES) {
    const address = `${scheme}gateway.invalid/v1?key=${SHORT_KEY}#token=otherkey`;
    const secrets = addressSecrets(address);
    assert.equal(redact(address, secrets), `${scheme}gateway.invalid/v1?key=***#token=***`);
    assert.equal(redact(`${SHORT_KEY} and otherkey`, secrets), '*** and ***');
  }
});

test('a percent-encoded name and value in the fragment are understood, and both spellings are hidden', () => {
  const written = 'made%2Fupky';
  for (const scheme of SCHEMES) {
    for (const name of ['api%5Fkey', 'X%2DApi%2D%4Bey']) {
      const secrets = addressSecrets(`${scheme}gateway.invalid/v1#${name}=${written}`);
      assert.equal(redact(`a ${written} b made/upky`, secrets), 'a *** b ***', name);
    }
    // 9 characters as written, 7 decoded.
    assert.deepEqual(addressSecrets(`${scheme}gateway.invalid/v1#key=mad%2Fupk`), []);
  }
});

test('a UUID just after a piece of the path that names a key is hidden, and after another piece it stays', () => {
  for (const before of ['key', 'api_key', 'token', 'api-token', 'API%5FKEY']) {
    for (const rest of [`${before}/${UUID}`, `${before}/${UUID}/v1`, `proxy/${before}/${UUID}?v=2`]) {
      hides(`https://gateway.invalid/${rest}`, UUID);
    }
  }
  for (const before of ['v1', 'deployments', 'monkey', 'key/v1', 'key/']) {
    assert.deepEqual(addressSecrets(`https://gateway.invalid/${before}/${UUID}/v1`), [], before);
  }
  // On its own, first in the path, and behind a host that ends like a name of a key.
  for (const address of [`https://gateway.invalid/${UUID}`, `https://gateway.token/${UUID}`]) {
    assert.deepEqual(addressSecrets(address), [], address);
  }
  assert.deepEqual(addressSecrets(`gateway.invalid/key/${UUID}`), []);
});

test("after '/key/' 20 characters with a digit are hidden; 19, and a word, stay readable", () => {
  assert.equal(PIECES.length, 19);
  assert.deepEqual(addressSecrets(`https://gateway.invalid/key/${PIECES}/v1`), []);
  hides(`https://gateway.invalid/key/${PIECES}x/v1`, `${PIECES}x`);
  for (const word of ['validate', 'made-up-words-without-a-digit']) {
    assert.deepEqual(addressSecrets(`https://gateway.invalid/token/${word}`), [], word);
  }
});

test("'sk-' and 'key-' before short pieces are hidden from 20 characters on, and not at 19", () => {
  for (const start of ['sk-', 'sk_', 'key-', 'key_', 'SK-', 'Key_']) {
    const key = `${start}ab12-cd34-ef56-gh78`.slice(0, 20);
    for (const rest of [`${key}/v1`, `api/v1/${key}`, `v1#${key}`, `v1#v=2&${key}`, `v1?${key}&v=2`]) {
      hides(`https://gateway.invalid/${rest}`, key);
      assert.deepEqual(addressSecrets(`https://gateway.invalid/${rest.replace(key, key.slice(0, 19))}`), [], rest);
      assert.deepEqual(addressSecrets(`gateway.invalid/${rest}`), [], rest);
    }
  }
  const written = 'sk%2Dab12-cd34-ef56-gh78';
  const secrets = addressSecrets(`https://gateway.invalid/${written}/v1`);
  assert.equal(redact(`a ${written} b ${decodeURIComponent(written)}`, secrets), 'a *** b ***');
});

test("a model's name with a date or a version stays readable", () => {
  for (const piece of ['my-model-2024-08-06-preview', 'openai/deployments/made-up-model-4.1/v1']) {
    for (const rest of [piece, `${piece}/v1`, `api/v1#${piece}`, `api/v1?${piece}`]) {
      assert.deepEqual(addressSecrets(`https://gateway.invalid/${rest}`), [], rest);
    }
  }
});

test('10,000 characters of fragment parts or of path pieces end within a second, and nothing throws', () => {
  for (const piece of ['#key=a&', '/key/a1']) {
    const text = piece.repeat(Math.ceil(10_000 / piece.length)).slice(0, 10_000);
    for (const scheme of ['https://', '']) {
      const started = performance.now();
      assert.doesNotThrow(() => addressSecrets(`${scheme}${text}`));
      assert.ok(performance.now() - started < 1000, `${scheme}${piece}`);
    }
  }
});
