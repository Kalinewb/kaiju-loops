// The hiding of secrets has a file of its own, runner/hide-secrets.ts, apart from the code that runs programs. What
// other files imported from runner/process.ts is passed on from there.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import * as hiding from '../runner/hide-secrets.ts';
import * as running from '../runner/process.ts';
import { setup } from './helpers/server.ts';

const source = (file: string) => readFileSync(new URL(`../runner/${file}`, import.meta.url), 'utf8');

const PASSED_ON = ['addressSecrets', 'hiddenForms', 'makeLogHider', 'proxySecrets', 'redact', 'redactDeep'] as const;

test('each name that is passed on is the very same function in both files', () => {
  for (const name of PASSED_ON) {
    assert.equal(typeof hiding[name], 'function', name);
    assert.equal(running[name], hiding[name], name);
  }
  assert.match(source('process.ts'), /export type \{ LogHider \} from '\.\/hide-secrets\.ts';/);
});

test('the file for hiding imports nothing from the file that runs programs', () => {
  const text = source('hide-secrets.ts');
  assert.doesNotMatch(text, /^\s*import\b/m);
  assert.doesNotMatch(text, /\bfrom\s*['"]|\bimport\s*\(/);
});

test('the file that runs programs defines none of the moved functions any more', () => {
  const moved = [
    'secretRanges', 'hideUpTo', 'redact', 'hiddenForms', 'isToken', 'namesKey', 'holdsToken', 'looksLikeKey',
    'percentDecoded', 'percentEncoded', 'spellings', 'addressSecrets', 'addressSignInSecrets', 'partSecrets',
    'querySecrets', 'fragmentSecrets', 'encodedInPath', 'encodedInQuery', 'pathSecrets', 'finerSecrets', 'pieceSecrets',
    'judgedPieces', 'signInEnds', 'signInSecrets', 'proxySecrets', 'makeLogHider', 'redactDeep',
  ];
  const defines = (text: string, name: string) => new RegExp(`\\b(function|const|let)\\s+${name}\\b`).test(text);
  const before = source('process.ts'), after = source('hide-secrets.ts');
  for (const name of moved) {
    assert.equal(defines(after, name), true, `hide-secrets.ts should define ${name}`);
    assert.equal(defines(before, name), false, `process.ts still defines ${name}`);
  }
});

// Made up, and put together here so that no line of this file looks like a real one.
const SIGN_IN = ['made', 'up', 'pass', 'word'].join('-');
const QUERY_KEY = ['query', 'value', 'made', 'up'].join('-');
const PATH_KEY = 'abcdefghij'.repeat(2) + '1234';
const ADDRESS = `https://someone:${SIGN_IN}@example.invalid/hook/${PATH_KEY}?api_key=${QUERY_KEY}`;

const assertHidden = (text: string) => {
  for (const secret of [SIGN_IN, QUERY_KEY, PATH_KEY]) assert.equal(text.includes(secret), false, text);
  assert.ok(text.includes('example.invalid'), text);
  assert.ok(text.includes('***'), text);
};

test('the new file hides the sign-in and the keys of an address in a text, in pieces and in a nested value', () => {
  const secrets = hiding.addressSecrets(ADDRESS);
  const line = `calling ${ADDRESS} now`;
  assertHidden(hiding.redact(line, secrets));

  const hider = hiding.makeLogHider(secrets);
  let sent = '';
  for (let at = 0; at < line.length; at += 3) sent += hider.push(line.slice(at, at + 3));
  assertHidden(sent + hider.flush());

  const deep = hiding.redactDeep({ steps: [{ said: line, count: 1 }] }, secrets);
  assertHidden(deep.steps[0]!.said);
  assert.equal(deep.steps[0]!.count, 1);
});

test('exec still hides a secret in the output of a program', async () => {
  const secret = ['not', 'a', 'real', 'secret'].join('-');
  const res = await running.exec(process.execPath, ['-e', 'process.stdout.write(`got ${process.argv[1]}`)', secret], { hide: [secret] });
  assert.equal(res.code, 0, res.stderr);
  assert.equal(res.stdout, `got ${secret}`);
  assert.equal(res.hidden?.stdout, 'got ***');
});

test('the package the server hands to a new machine holds the file for hiding', async (t) => {
  const s = setup();
  t.after(() => s.close());
  const res = await s.raw('/runner-package.tgz');
  assert.equal(res.status, 200);
  const tar = gunzipSync(Buffer.from(await res.arrayBuffer()));
  const names: string[] = [];
  for (let at = 0; at + 512 <= tar.length && tar[at] !== 0;) {
    const field = (from: number, length: number) => tar.subarray(at + from, at + from + length).toString('utf8').replace(/\0.*$/s, '');
    names.push(field(0, 100));
    at += 512 + Math.ceil(parseInt(field(124, 12).trim() || '0', 8) / 512) * 512;
  }
  assert.ok(names.includes('runner/hide-secrets.ts'), names.join(', '));
});
