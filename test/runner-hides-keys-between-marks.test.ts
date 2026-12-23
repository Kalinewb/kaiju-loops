// A key between '/' in a query or fragment, behind a second '?' or behind a '\' is hidden on its own too. The lengths are
// tried on both sides of 20 (boundary value testing). Every value here is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { addressSecrets, redact } from '../runner/process.ts';

const BASE = 'https://gateway.invalid';
const UUID = '123e4567-e89b-42d3-a456-426614174000';
/** 20 characters with a digit, in runs that are all short: a key only because of the piece before it. */
const TOKEN = 'made-up-tok-12345678';
const SHORT = TOKEN.slice(0, -1);

/** Each place a key can stand in, behind the piece `name`. */
const places = (name: string, key: string): string[] => [
  // (a) between '/' in a query part, or in a fragment part with '=' and no '?'.
  `/#/${name}/${key}/v=2`,
  `/?/${name}/${key}/x=1`,
  `/?a=1&/${name}/${key}/x=1`,
  // (b) in a route after a second '?' in the fragment.
  `/#/a?x/${name}/${key}?y`,
  // (c) after a '\', in the path, the query and the fragment.
  `/${name}\\${key}`,
  `/v1\\${name}\\${key}\\x`,
  `\\${name}\\${key}`,
  `/?x\\${name}\\${key}`,
  `/#/${name}\\${key}`,
  // Between '&', '#' and '='.
  `/?${name}&${key}`,
  `/#x=1&${name}#${key}`,
];

const hidden = (text: string, address: string): string => redact(text, addressSecrets(address));

test('(1) a UUID and a token of 20 characters are hidden in the address and on their own', () => {
  assert.equal(TOKEN.length, 20);
  for (const key of [UUID, TOKEN]) {
    for (const place of places('key', key)) {
      const address = `${BASE}${place}`;
      // The route after the second '?' was hidden together with what follows its own '?', and still is.
      const expected = address.replace(place.startsWith('/#/a?x') ? `${key}?y` : key, '***');
      assert.equal(hidden(address, address), expected, place);
      assert.equal(hidden(`no such key: ${key}.`, address), 'no such key: ***.', place);
    }
  }
});

test('(1) with 19 characters nothing is hidden', () => {
  assert.equal(SHORT.length, 19);
  for (const place of places('key', SHORT)) {
    // With '?y' the piece is 21 characters long and was hidden before; that is asked below.
    if (!place.startsWith('/#/a?x')) assert.deepEqual(addressSecrets(`${BASE}${place}`), [], place);
  }
  assert.deepEqual(addressSecrets(`${BASE}/#/a?x/key/${SHORT}`), []);
  const address = `${BASE}/#/a?x/key/${SHORT}?y`;
  assert.equal(hidden(address, address), `${BASE}/#/a?x/key/***`);
  assert.equal(hidden(`no such key: ${SHORT}.`, address), `no such key: ${SHORT}.`);
});

test("(1) a '\\' ends a piece in http, https, ws, wss and ftp, in any case", () => {
  for (const scheme of ['http', 'https', 'HTTPS', 'ws', 'wss', 'ftp']) {
    const address = `${scheme}://gateway.invalid/key\\${UUID}`;
    assert.equal(hidden(`no such key: ${UUID}.`, address), 'no such key: ***.', scheme);
  }
});

test("(2) after 'v1' or 'monkey' the UUID stays readable, and so do names of models", () => {
  for (const name of ['v1', 'monkey']) {
    for (const place of places(name, UUID)) assert.deepEqual(addressSecrets(`${BASE}${place}`), [], place);
  }
  for (const model of ['openai/deployments/made-up-model-4.1/v1', 'x/my-model-2024-08-06-preview']) {
    for (const before of ['/', '/?', '/#/', '/#/a?x/', '/?x\\', '/x\\']) {
      assert.deepEqual(addressSecrets(`${BASE}${before}${model}`), [], `${before}${model}`);
      const backslashes = `${before}${model.replaceAll('/', '\\')}`;
      assert.deepEqual(addressSecrets(`${BASE}${backslashes}`), [], backslashes);
    }
  }
});

test('(3) an address that was hidden before reads as it did', () => {
  for (const [address, expected] of [
    ['https://name:made-up-password@gateway.invalid:3128', 'https://name:***@gateway.invalid:3128'],
    ['http://name:made\\up-password@gateway.invalid:3128', 'http://name:***@gateway.invalid:3128'],
    [`${BASE}/?api_key=madeupky`, `${BASE}/?api_key=***`],
    [`${BASE}/v1/madeuprun12345678901/x`, `${BASE}/v1/***/x`],
    [`${BASE}/#/key/madeuprun12345678901`, `${BASE}/#***`],
    [`${BASE}/#/key/ab12-cd34-ef56?gh78-ij90-kl`, `${BASE}/#/key/***`],
  ] as const) {
    assert.equal(hidden(address, address), expected, address);
  }
});

test("(4) in 'socks5://' a '\\' parts nothing", () => {
  for (const key of [UUID, TOKEN]) {
    for (const place of [`/key\\${key}`, `\\key\\${key}`, `/?x\\key\\${key}`, `/#/key\\${key}`]) {
      assert.deepEqual(addressSecrets(`socks5://gateway.invalid${place}`), [], place);
    }
    // The other marks part pieces there too.
    const address = `socks5://gateway.invalid/#/key/${key}/v=2`;
    assert.equal(hidden(`no such key: ${key}.`, address), 'no such key: ***.');
  }
});

test("(4) without '://' none of these keys is looked for", () => {
  for (const key of [UUID, TOKEN]) {
    for (const place of places('key', key)) assert.deepEqual(addressSecrets(`gateway.invalid${place}`), [], place);
  }
});

test('(5) such a piece is hidden as written, decoded and percent-encoded', () => {
  const written = 'made%2Dup%3Atok%3A12345678';
  const forms = [written, decodeURIComponent(written), encodeURIComponent(decodeURIComponent(written))];
  assert.equal(new Set(forms).size, 3);
  assert.equal(forms[1]!.length, 20);
  for (const place of places('key', written)) {
    const address = `${BASE}${place}`;
    for (const form of forms) assert.equal(hidden(`a ${form} b`, address), 'a *** b', `${place} ${form}`);
  }
});

test('(6) 10,000 characters of marks are judged within a second, and nothing throws', () => {
  for (const piece of ['?a/b=c\\', '#/key/a1?']) {
    const text = piece.repeat(Math.ceil(10_000 / piece.length)).slice(0, 10_000);
    for (const before of ['https://gateway.invalid/', 'socks5://gateway.invalid/', '']) {
      const started = performance.now();
      assert.doesNotThrow(() => addressSecrets(`${before}${text}`));
      assert.ok(performance.now() - started < 1000, `${before}${piece}`);
    }
  }
});
