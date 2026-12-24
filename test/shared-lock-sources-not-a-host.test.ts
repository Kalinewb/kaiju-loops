// A sign-in part whose first part holds a character that no host name can hold is hidden whole, also with a dot before
// the "/", more than one "/" or an apostrophe followed by punctuation. With an ordinary first part those shapes stay as
// they are. Every value is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { lockSources } from '../shared/lock-sources.ts';

const read = (line: string) => lockSources([line]);
const is = (line: string, place: string, shown: string) => assert.deepEqual(read(line).places, [{ place, lines: 1, first: shown }], line);
const encoded = (address: string) => `url ${encodeURIComponent(address)}`;
const MARKS = ['+', '=', '~', '!', '$', '*', '%'];
const HOSTS = ['host', 'host.example.invalid', 'nexus:8081', '10.0.15.5', '[::1]'];
/** A dot before the "/", two or more "/", and an apostrophe or a backtick followed by punctuation. */
const shapes = (mark: string) => [
  `ma${mark}de.cd/ef`, `.ma${mark}de/ef`,
  `ma${mark}de/cd/ef`, `ma${mark}de//cd/ef`, `ma${mark}de.cd/gh/ef`,
  `ma${mark}de',up`, `ma${mark}de')up`, `ma${mark}de\`;up`, `ma${mark}de',up/ef`, `ma${mark}de',me@up`,
];

test('each shape with such a character in its first part is hidden whole, and the host after the "@" is named', () => {
  for (const mark of MARKS) {
    for (const token of shapes(mark)) {
      for (const host of HOSTS) {
        for (const path of ['', '/x.tgz', '/@scope/x.tgz', '/pkg@latest']) {
          is(`https://${token}@${host}${path}`, `https://***@${host}`, `https://***@${host}${path}`);
        }
      }
    }
  }
});

test('the same inside an encoded address', () => {
  for (const mark of MARKS) {
    for (const token of shapes(mark)) {
      for (const host of HOSTS) {
        const address = `https://${token}@${host}/x.tgz`;
        // With the apostrophe as written, as encodeURIComponent leaves it, and as a code.
        for (const line of [encoded(address), encoded(address).replaceAll("'", '%27')]) {
          is(line, `https://***@${host}`, `url https://***@${host}/x.tgz`);
        }
      }
    }
  }
});

test('with an ordinary first part the line stays, and the first part is named as the host', () => {
  // On purpose: by its form each of these first parts is a host name, and naming the right host comes first. So the line
  // is not changed, although it could be a token.
  for (const [address, place] of [
    ['https://ab.cd/ef@host', 'https://ab.cd'],
    ['https://ab/cd/ef@host', 'https://ab'],
    ["https://made',up@host", 'https://made'],
    ["https://made')up@host", 'https://made'],
    ['https://nexus.lan2/a@host', 'https://nexus.lan2'],
    ['https://build_1/a/b@host', 'https://build_1'],
    ["https://made',up+x=y@host", 'https://made'],
  ] as const) is(address, place, address);
  for (const address of ['https://ab.cd/ef@host', 'https://nexus.lan2/a@host']) {
    is(encoded(address), address.slice(0, address.lastIndexOf('/')), `url ${address}`);
  }
});

test('where no "@" can end a sign-in part, or a ":" stands before it, the line stays', () => {
  for (const [address, place] of [
    ['https://a+b.cd/pkg@latest', 'https://a+b.cd'],
    ['https://a+b.cd/ef/@scope/x.tgz', 'https://a+b.cd'],
    ['https://a+b/c/x.y@host', 'https://a+b'],
    ['https://a+b.cd/ef?by=me@host', 'https://a+b.cd'],
    ['https://a+b.cd:8080/ef/gh@host', 'https://a+b.cd:8080'],
    ['https://[fe80::1%25made]/a/b@host', 'https://[fe80::1%25made]'],
    ["https://a+b',up@1.2.3.tgz", 'https://a+b'],
  ] as const) is(address, place, address);
});

test('an address on an ordinary host with "+" or "=" in its path or query keeps its host and its line', () => {
  const host = 'https://host.example.invalid';
  for (const rest of ['/c++/x@1.2.3.tgz', '/c++/x/y@other', '/a=b/c@other.example.invalid', '?q=a+b/c@other', '#a=b/c@other', '/x.tgz?v=1.0.0+build&by=me@other']) {
    is(`${host}${rest}`, host, `${host}${rest}`);
    is(encoded(`${host}${rest}`), host, `url ${host}${rest}`);
  }
  // Decoding writes the quote that closes an address as a code. That "%" is not part of the first part, so the line is
  // read as it was.
  is("'https%3A%2F%2Fhost.example.invalid'/a@other", `${host}%27`, `'${host}%27/a@other`);
});

test('two addresses joined by a quote and a comma are each named with their own host', () => {
  for (const [first, second, places] of [
    ['https://a.example.invalid', 'https://b.example.invalid', ['https://a.example.invalid', 'https://b.example.invalid']],
    ['https://a+b', 'https://me@b.example.invalid', ['https://a+b', 'https://***@b.example.invalid']],
    ['https://ma+de/cd/ef@a.example.invalid', 'https://b.example.invalid/c++', ['https://***@a.example.invalid', 'https://b.example.invalid']],
  ] as const) {
    assert.deepEqual(read(`['${first}','${second}']`).places.map((p) => p.place), places, first);
  }
});

test('very long lines are each read in under one second', () => {
  const many = (part: string) => part.repeat(Math.ceil(500_000 / part.length));
  for (const line of [
    `https://${many('a+b/')}@host`, `https://${many('a+b/')}a@host`, `https://${many("a+',")}@host`,
    `${many('https://a+b/')}@host`, `${many("https://a+',")}@host`, many('https://a+b/c@'), `https://a+${many('@')}`,
  ]) {
    const start = performance.now();
    read(line);
    assert.ok(performance.now() - start < 1000, `${line.slice(0, 40)}: ${performance.now() - start}`);
  }
});
