// A sign-in name, token or secret value in a lock file line that holds an apostrophe, or one "/", is hidden whole, and
// the real host is still named. Every value is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { lockSources } from '../shared/lock-sources.ts';

const read = (line: string) => lockSources([line]);
const names = (line: string) => read(line).places.map((p) => p.place);
const is = (line: string, place: string, shown: string) => assert.deepEqual(read(line).places, [{ place, lines: 1, first: shown }], line);
const encoded = (address: string) => `url ${encodeURIComponent(address)}`;

test('a sign-in name or token with an apostrophe or a backtick and no ":" is hidden', () => {
  for (const token of ["made'up", 'made`up', "'madeup", "madeup'", "made''up", "made'/up", "made/u'p", "me@made'up", "me'made@up"]) {
    for (const host of ['host.example.invalid', 'host', '10.0.15.5']) {
      is(`https://${token}@${host}/x.tgz`, `https://***@${host}`, `https://***@${host}/x.tgz`);
    }
    is(encoded(`https://${token}@host.example.invalid/x.tgz`), 'https://***@host.example.invalid', 'url https://***@host.example.invalid/x.tgz');
    is(`'https://${token}@host.example.invalid'`, 'https://***@host.example.invalid', "'https://***@host.example.invalid'");
  }
  is("https://o'brien:made-up@host.example.invalid/x.tgz", 'https://***@host.example.invalid', 'https://***@host.example.invalid/x.tgz');
});

test('an "@" later in the path or query does not take the place of the real host', () => {
  for (const token of ["made'up", 'made`up', "me'made@up"]) {
    for (const rest of ['/pkg@latest', '/pkg@registry.example.invalid', '/a/b@registry.example.invalid', '/x.tgz?by=a@b.example.invalid', '/x#a@b.example.invalid', '?by=a@b.example.invalid']) {
      is(`https://${token}@evil.example.invalid${rest}`, 'https://***@evil.example.invalid', `https://***@evil.example.invalid${rest}`);
    }
  }
});

test('a quote that closes an address takes no text after it for a sign-in part', () => {
  for (const line of [
    "'https://host.example.invalid','a@b'",
    "{url: 'https://host.example.invalid', by: 'a@b.example.invalid'}",
    "'https://host.example.invalid':'a@b.example.invalid'",
    "'https://host.example.invalid'+'@scope'",
    "'https://host.example.invalid'/a@b.example.invalid",
  ]) is(line, 'https://host.example.invalid', line);
});

test('a token with one "/" and no ":" is hidden, raw and decoded', () => {
  for (const token of ['abc/def', 'made/up', '/madeup', 'Made1+/up=', "made/u'p"]) {
    for (const host of ['host', 'host.example.invalid', 'nexus:8081', '10.0.15.5', '[::1]']) {
      for (const path of ['', '/x.tgz', '/@scope/x.tgz', '/pkg@latest', '/pkg@registry.example.invalid']) {
        const address = `https://${token}@${host}${path}`;
        is(address, `https://***@${host}`, `https://***@${host}${path}`);
        is(encoded(address), `https://***@${host}`, `url https://***@${host}${path}`);
      }
    }
  }
});

test('a path with an "@" keeps its host and its line', () => {
  for (const [line, place] of [
    ['http://localhost:4873/@scope/x.tgz', 'http://localhost:4873'],
    ['http://localhost/a@b', 'http://localhost'],
    ['http://registry/@scope/x.tgz', 'http://registry'],
    ['http://nexus/repository/npm/@scope/x/-/x-1.0.0.tgz', 'http://nexus'],
    ['http://nexus/repository/pypi/pkg@latest', 'http://nexus'],
    ['http://nexus/pkg@latest', 'http://nexus'],
    ['http://nexus/lodash@4.17.21', 'http://nexus'],
    ['http://nexus/oak@v12.0.0/mod.ts', 'http://nexus'],
    ['http://nexus/npm/pkg@1.0.tgz', 'http://nexus'],
    ['http://nexus/pkg@1.0.tgz', 'http://nexus'],
    ['http://nexus/pkg@v2', 'http://nexus'],
    ['git+http://gitserver/org/repo.git@main', 'git+http://gitserver'],
    ['git+http://gitserver/org/repo@feature', 'git+http://gitserver'],
    ['http://nexus/repo.git@feature', 'http://nexus'],
    ['http://nexus/assets/icon@2x.png', 'http://nexus'],
    ['http://nexus/icon@2x.png', 'http://nexus'],
    ['http://nexus/pkgs/user@example.com/x.tgz', 'http://nexus'],
    ['http://nexus/x.tgz?by=a@b', 'http://nexus'],
    ['https://unpkg.example.invalid/react@latest/x.js', 'https://unpkg.example.invalid'],
    ['file:///home/a/b@c', 'file://'],
  ] as const) is(line, place, line);
});

test('a first part of numbers, decimal or hex, is a host and is named', () => {
  for (const host of ['2130706433', '0x7f000001', '017700000001']) {
    for (const path of ['/a@registry.example.invalid', '/def@host', '/x/a@registry.example.invalid']) {
      is(`http://${host}${path}`, `http://${host}`, `http://${host}${path}`);
    }
  }
});

test('a secret value with an apostrophe is hidden whole, and the closing quote stays', () => {
  const host = 'https://host.example.invalid';
  for (const value of ["made'up", 'made`up', "'madeup", "made''up", "made',up", "made');up"]) {
    for (const mark of ['?_authToken=', '#secret=', '?v=1&key=']) {
      const address = `${host}/x${mark}${value}`;
      const safe = `${host}/x${mark}***`;
      is(address, host, safe);
      is(`'${address}'`, host, `'${safe}'`);
      is(`url('${address}'), next`, host, `url('${safe}'), next`);
      is(`"${address}"`, host, `"${safe}"`);
      is(`${address}&v=2`, host, `${safe}&v=2`);
    }
  }
  is(`'${host}/x?token='`, host, `'${host}/x?token='`);
  is(`${host}/x?v=1'?token=made'up`, host, `${host}/x?v=1'?token=***`);
});

test('a secret value with an apostrophe inside a decoded address is hidden whole', () => {
  const address = "https://host.example.invalid/x?_authToken=made'up";
  // With the apostrophe as written, as encodeURIComponent leaves it, and as a code.
  for (const line of [encoded(address), encoded(address).replaceAll("'", '%27')]) {
    is(line, 'https://host.example.invalid', 'url https://host.example.invalid/x?_authToken=***');
  }
  const wrapped = `'${encodeURIComponent('https://host.example.invalid/x?token=madeup')}'`;
  is(wrapped, 'https://host.example.invalid', "'https://host.example.invalid/x?token=***'");
});

test('a sign-in name without a scheme that holds an apostrophe is hidden whole', () => {
  for (const name of ["o'brien", 'o`brien', "obrien'", "o'b'rien"]) {
    for (const [before, after] of [['', ''], ['remote: ', ''], ["'", "'"], ["url:'", "'"], ['url:', ''], ['a/', '']] as const) {
      is(`${before}${name}@example.invalid:a/b${after}`, '***@example.invalid:', `${before}***@example.invalid:a/b${after}`);
    }
  }
});

test('a package and its version, and "git", are read as before', () => {
  for (const line of ["'left-pad@npm:1.3.0'", "'@scope/x@npm:^1.0.0':", "it's@workspace:packages/a", "'a@file:../a'", "'@types.example:a/b'"]) {
    assert.deepEqual(names(line), [], line);
  }
  is("'git@example.invalid:a/b'", 'git@example.invalid:', "'git@example.invalid:a/b'");
});

test('very long lines are each judged within a second', () => {
  const many = (part: string) => part.repeat(Math.ceil(500_000 / part.length));
  const lines = [many("https://a'x"), `${many("https://a'x")}@h`, many('https://a/'), `${many('https://a/')}x@h`, many('https://a/?'), many('@'), many('a://b/c@'), many('a://b/c/'), many(`a://b/${'c/'.repeat(100)}@h `), `https://a/${many('b')}@h`, `https://a/${many('@1.1.')}`,
    `?token=${many("'")}x`, many('?token='), many("?token=',"), many('?a='), many("'"), `${many("a'")}@`, `https://${many("'")}x/`, `https://${many("a'")}/a@h`, many("https://''/"), many("'a@b.c:")];
  for (const line of lines) {
    const start = performance.now();
    read(line);
    assert.ok(performance.now() - start < 1000, `${line.slice(0, 40)}: ${performance.now() - start}`);
  }
});
