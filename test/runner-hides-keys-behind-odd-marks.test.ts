// A key behind a piece that names one is hidden on its own also when the separator between them is doubled or
// percent-encoded. Each kind of spelling is one class of inputs (equivalence partitioning), and the lengths are tried on
// both sides of 20 (boundary value testing). Every value here is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { addressSecrets, redact } from '../runner/process.ts';

const BASE = 'https://gateway.invalid';
const UUID = '123e4567-e89b-42d3-a456-426614174000';
/** 20 characters with a digit, in runs that are all short: a key only because of the piece before it. */
const TOKEN = 'made-up-tok-12345678';
const SHORT = TOKEN.slice(0, -1);
const BACKSLASH_SCHEMES = ['http', 'https', 'HTTPS', 'ws', 'wss', 'ftp'];

/** Doubled and tripled separators, also a '/' and a '\' together. */
const DOUBLED = ['//', '///', '\\\\', '\\\\\\', '/\\', '\\/'];
const ENCODED = ['%2F', '%2f', '%2F%2F', '%2F%2F%2F'];
const ENCODED_BACKSLASH = ['%5C', '%5c', '%5C%5C', '%5C%5C%5C'];

/** Places where nothing but the piece `name` can make the key a secret: in the path, the query and the fragment. */
const places = (name: string, sep: string, key: string): string[] => [
  `/${name}${sep}${key}`,
  `/v1/x${sep}${name}${sep}${key}/y`,
  `/?${name}${sep}${key}`,
  `/?a=1&x${sep}${name}${sep}${key}`,
  `/#${name}${sep}${key}`,
  `/#/x${sep}${name}${sep}${key}`,
  `/#/a?x${sep}${name}${sep}${key}`,
];
/** Places where the key stands in a value, which is hidden as one when it is long enough. */
const valuePlaces = (name: string, sep: string, key: string): string[] => [
  `/?r=${sep}${name}${sep}${key}`,
  `/#r=${sep}${name}${sep}${key}`,
];

const hidden = (text: string, address: string): string => redact(text, addressSecrets(address));
const alone = (key: string): string => `no such key: ${key}.`;

function assertHidden(address: string, expected: string, key: string): void {
  assert.equal(hidden(address, address), expected, address);
  assert.equal(hidden(alone(key), address), 'no such key: ***.', address);
}

test('(1) behind a doubled or tripled separator the key is hidden, in the address and alone', () => {
  assert.equal(TOKEN.length, 20);
  for (const key of [UUID, TOKEN]) {
    for (const sep of DOUBLED) {
      for (const place of places('key', sep, key)) {
        const address = `${BASE}${place}`;
        // With a '/' and a '\\' together, one of the two can be hidden with the key, as before.
        if (sep !== '/\\' && sep !== '\\/') assertHidden(address, address.replace(key, '***'), key);
        else {
          assert.ok(!hidden(address, address).includes(key), address);
          assert.equal(hidden(alone(key), address), 'no such key: ***.', address);
        }
      }
      for (const place of valuePlaces('key', sep, key)) {
        const address = `${BASE}${place}`;
        assertHidden(address, `${address.slice(0, address.indexOf('=') + 1)}***`, key);
      }
    }
  }
});

test('(2) behind a percent-encoded separator the key is hidden, in the address and alone', () => {
  for (const key of [UUID, TOKEN]) {
    for (const [scheme, seps] of [
      ['https', ENCODED], ...BACKSLASH_SCHEMES.map((s) => [s, ENCODED_BACKSLASH] as const),
    ] as const) {
      for (const sep of seps) {
        for (const place of places('key', sep, key)) {
          const address = `${scheme}://gateway.invalid${place}`;
          assertHidden(address, address.replace(key, '***'), key);
        }
        for (const place of valuePlaces('key', sep, key)) {
          const address = `${scheme}://gateway.invalid${place}`;
          assertHidden(address, `${address.slice(0, address.indexOf('=') + 1)}***`, key);
        }
      }
    }
  }
});

test('(2) in a query and a fragment the other encoded separators part pieces too', () => {
  for (const sep of ['%3F', '%26', '%23', '%3D', '%3d']) {
    for (const place of [`/?x${sep}key${sep}${UUID}`, `/#x${sep}key${sep}${UUID}`]) {
      const address = `${BASE}${place}`;
      assertHidden(address, address.replace(UUID, '***'), UUID);
    }
    // They part nothing in a path.
    assert.deepEqual(addressSecrets(`${BASE}/x${sep}key${sep}${UUID}`), [], sep);
  }
});

test('(2) a separator that is partly encoded, partly written, parts the same', () => {
  // A whole piece after '/key/' that begins with an encoded separator was hidden as one before, and still is.
  for (const [path, shown] of [
    [`/key%2F/${UUID}`, '/key%2F/***'],
    [`/%2Fkey/${UUID}`, '/%2Fkey/***'],
    [`/key/%2F${UUID}`, '/key/***'],
    [`/key%2F\\${UUID}`, '/key%2F***'],
    [`/key\\%2F${UUID}`, '/key\\***'],
    [`/#/key%5C/${UUID}`, '/#/key%5C/***'],
  ] as const) {
    assertHidden(`${BASE}${path}`, `${BASE}${shown}`, UUID);
  }
});

test('(2) such a piece is hidden as written, decoded and percent-encoded', () => {
  const written = 'made%2Dup%3Atok%3A12345678';
  const forms = [written, decodeURIComponent(written), encodeURIComponent(decodeURIComponent(written))];
  assert.equal(new Set(forms).size, 3);
  assert.equal(forms[1]!.length, 20);
  for (const place of [...places('key', '%2F', written), ...valuePlaces('key', '%2F', written)]) {
    const address = `${BASE}${place}`;
    for (const form of forms) assert.equal(hidden(`a ${form} b`, address), 'a *** b', `${place} ${form}`);
  }
});

test("(3) after 'v1' or 'monkey' the key stays readable, and so do names of models", () => {
  for (const sep of [...DOUBLED, ...ENCODED, ...ENCODED_BACKSLASH]) {
    for (const name of ['v1', 'monkey']) {
      for (const key of [UUID, TOKEN]) {
        for (const place of places(name, sep, key)) assert.deepEqual(addressSecrets(`${BASE}${place}`), [], place);
        // The value is long enough to be hidden as one, as before; the key alone stays.
        for (const place of valuePlaces(name, sep, key)) {
          assert.equal(hidden(alone(key), `${BASE}${place}`), alone(key), place);
        }
      }
    }
    for (const model of ['openai/deployments/made-up-model-4.1/v1', 'x/my-model-2024-08-06-preview']) {
      for (const before of ['/', '/?', '/#/', '/#/a?x/', '/?x\\', '/x\\']) {
        const place = `${before}${model.replaceAll('/', sep)}`;
        assert.deepEqual(addressSecrets(`${BASE}${place}`), [], place);
      }
    }
  }
});

test('(4) with 19 characters nothing is hidden', () => {
  assert.equal(SHORT.length, 19);
  for (const sep of [...DOUBLED, ...ENCODED, ...ENCODED_BACKSLASH]) {
    for (const place of places('key', sep, SHORT)) {
      // After '/key/' the piece '\\' with the key behind it is 20 characters long, and was hidden as one before.
      if (sep !== '/\\') assert.deepEqual(addressSecrets(`${BASE}${place}`), [], place);
      else assert.equal(hidden(alone(SHORT), `${BASE}${place}`), alone(SHORT), place);
    }
    for (const place of valuePlaces('key', sep, SHORT)) {
      assert.equal(hidden(alone(SHORT), `${BASE}${place}`), alone(SHORT), place);
    }
  }
});

test("(5) in 'socks5://' neither '\\' nor %5C parts anything", () => {
  for (const key of [UUID, TOKEN]) {
    for (const sep of ['\\', '\\\\', ...ENCODED_BACKSLASH]) {
      for (const place of places('key', sep, key)) {
        assert.deepEqual(addressSecrets(`socks5://gateway.invalid${place}`), [], place);
      }
    }
    // The other separators part pieces there too.
    for (const sep of ['//', '%2F']) {
      for (const place of places('key', sep, key)) {
        const address = `socks5://gateway.invalid${place}`;
        assertHidden(address, address.replace(key, '***'), key);
      }
    }
  }
});

test("(5) without '://' none of these keys is looked for", () => {
  for (const key of [UUID, TOKEN]) {
    for (const sep of [...DOUBLED, ...ENCODED, ...ENCODED_BACKSLASH]) {
      for (const place of places('key', sep, key)) {
        assert.deepEqual(addressSecrets(`gateway.invalid${place}`), [], place);
      }
      for (const place of valuePlaces('key', sep, key)) {
        assert.equal(hidden(alone(key), `gateway.invalid${place}`), alone(key), place);
      }
    }
  }
});

test('(6) a code that cannot be decoded, beside a key, does not throw', () => {
  for (const text of [`%ZZ%2Fkey%2F${UUID}`, `key%2F${UUID}%2F%ZZ`, `%E0%A4%2Fkey%2F%2F${UUID}`]) {
    for (const place of [`/${text}`, `/?${text}`, `/#/${text}`]) {
      assert.equal(hidden(alone(UUID), `${BASE}${place}`), 'no such key: ***.', place);
    }
  }
  for (const text of [`key%ZZ/${UUID}`, `key/%ZZ%2F${UUID}`, `key%2F%ZZ${UUID}`, 'key//made-up-\ud800-tok-12345678', '%']) {
    for (const place of [`/${text}`, `/?${text}`, `/#/${text}`]) {
      assert.doesNotThrow(() => addressSecrets(`${BASE}${place}`), place);
    }
  }
});

test('(7) 10,000 characters of separators are judged within a second', () => {
  for (const piece of ['%2Fkey%2F', 'key//']) {
    const text = piece.repeat(Math.ceil(10_000 / piece.length)).slice(0, 10_000);
    for (const before of ['https://gateway.invalid/', 'https://gateway.invalid/?', 'https://gateway.invalid/#', '']) {
      const started = performance.now();
      assert.doesNotThrow(() => addressSecrets(`${before}${text}`));
      assert.ok(performance.now() - started < 1000, `${before}${piece}`);
    }
  }
});
