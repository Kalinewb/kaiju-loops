// Outside data can use a key or a token as the name of a field, such as a tool result keyed by address. redactDeep hides
// secrets in those names as in the values, and loses no entry when two names become the same once hidden.
import test from 'node:test';
import assert from 'node:assert/strict';
import { addressSecrets, hiddenForms, redactDeep } from '../runner/hide-secrets.ts';

const KEY = ['made', 'up', 'key', '1234'].join('-');
const OTHER = ['made', 'up', 'token', '5678'].join('-');

test('a field whose name holds a known key is written with the key hidden', () => {
  assert.deepEqual(redactDeep({ [KEY]: 1 }, [KEY]), { '***': 1 });
  assert.deepEqual(redactDeep({ [`GET /v1?k=${KEY} done`]: KEY }, [KEY]), { 'GET /v1?k=*** done': '***' });
});

test('a key in an address, and a key as it stands in a JSON text, are hidden in a field name too', () => {
  const address = `https://files.example.test/get?token=${KEY}`;
  assert.deepEqual(redactDeep({ [address]: 'read' }, addressSecrets(address)), { 'https://files.example.test/get?token=***': 'read' });
  const quoted = ['made', 'up "quoted"', 'key'].join(' ');
  const line = JSON.stringify({ said: quoted });
  assert.deepEqual(redactDeep({ [line]: true }, hiddenForms([quoted])), { '{"said":"***"}': true });
});

test('fields that become the same name once hidden all keep their values, told apart by a number', () => {
  const hidden = redactDeep({ [KEY]: 'first', [OTHER]: 'second', [KEY + OTHER]: 'third' }, [KEY, OTHER, KEY + OTHER]);
  assert.deepEqual(Object.entries(hidden), [['***', 'first'], ['*** (2)', 'second'], ['*** (3)', 'third']]);
});

test('a hidden name never takes the place of a field that has that name already', () => {
  const hidden = redactDeep({ [KEY]: 'a', [OTHER]: 'b', '***': 'c', '*** (2)': 'd' }, [KEY, OTHER]);
  assert.deepEqual(hidden, { '*** (3)': 'a', '*** (4)': 'b', '***': 'c', '*** (2)': 'd' });
});

test('many fields that become the same name are all kept', () => {
  const value = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`${KEY}${i}`, i]));
  const hidden = redactDeep(value, Object.keys(value));
  assert.equal(Object.keys(hidden).length, 500);
  assert.deepEqual(Object.values(hidden), Object.values(value));
  assert.ok(!JSON.stringify(hidden).includes(KEY));
});

test('a field name without a secret is unchanged', () => {
  const value = { outcome: 'ok', 'files changed': ['a.txt'], '': null, ['__proto__']: 'own field', count: 0 };
  const hidden = redactDeep(value, [KEY]);
  assert.deepEqual(Object.entries(hidden), Object.entries(value));
  assert.notEqual(hidden, value, 'it is a copy');
});

test('names in nested objects and arrays are hidden, and the given value is left as it was', () => {
  const value = { steps: [{ seen: { [KEY]: [{ [OTHER]: `said ${KEY}` }, 2, false] } }], [OTHER]: { [KEY]: null } };
  const before = JSON.stringify(value);
  assert.deepEqual(redactDeep(value, [KEY, OTHER]), {
    steps: [{ seen: { '***': [{ '***': 'said ***' }, 2, false] } }],
    '***': { '***': null },
  });
  assert.equal(JSON.stringify(value), before);
});
