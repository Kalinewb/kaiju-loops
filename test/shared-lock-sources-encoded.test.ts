// The places a lock file names when they are written with percent signs, with another sign-in name than "git", or with a
// password that holds an apostrophe. Every value is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { lockSources } from '../shared/lock-sources.ts';

const read = (line: string) => lockSources([line]);
const names = (line: string) => read(line).places.map((p) => p.place);
const shownOf = (line: string) => read(line).places[0]!.first;
const hidden = (line: string, ...secrets: string[]) => {
  const answer = JSON.stringify(read(line));
  for (const secret of secrets) assert.ok(!answer.includes(secret), `${secret} in ${answer}`);
};
const yarn = (address: string) => `  resolution: "a@npm:1.0.0::__archiveUrl=${address}"`;

test('an encoded address names its host and is shown decoded, with small and capital codes', () => {
  for (const address of ['https%3A%2F%2Fhost.example.invalid%2Fa.tgz', 'https%3a%2f%2fhost.example.invalid%2fa.tgz']) {
    assert.deepEqual(names(yarn(address)), ['https://host.example.invalid']);
    assert.equal(shownOf(yarn(address)), 'resolution: "a@npm:1.0.0::__archiveUrl=https://host.example.invalid/a.tgz"');
  }
});

test('the sign-in part and the secret values of an encoded address are hidden', () => {
  const signed = yarn('https%3A%2F%2Fme%3Amade-up%40host.example.invalid%2Fa.tgz');
  assert.deepEqual(names(signed), ['https://***@host.example.invalid']);
  hidden(signed, 'made-up');
  const query = yarn('https%3A%2F%2Fhost.example.invalid%2Fa.tgz%3F_authToken%3Dmade-up');
  assert.deepEqual(names(query), ['https://host.example.invalid']);
  hidden(query, 'made-up');
});

test('a password whose decoded form holds a space, a quote or a line break is hidden whole', () => {
  for (const code of ['%20', '%22', '%27', '%0A', '%3C', '%5C']) {
    const line = yarn(`https%3A%2F%2Fme%3Amade${code}up%40host.example.invalid%2Fa.tgz`);
    assert.deepEqual(names(line), ['https://***@host.example.invalid'], code);
    hidden(line, 'made', 'up%40');
    assert.doesNotMatch(shownOf(line), /[\r\n]/);
  }
});

test('a literal apostrophe or backtick in the sign-in part of an encoded address is hidden whole', () => {
  // encodeURIComponent leaves an apostrophe as it is.
  for (const sign of ["me%3Amade'up", 'me%3Amade`up', "me%3A'madeup", "made'up", "me%3Amade'%2Fup", "me%3Amade',up"]) {
    for (const at of ['%40', '@']) {
      const address = `https%3A%2F%2F${sign}${at}host.example.invalid%2Fa.tgz`;
      for (const line of [yarn(address), `url '${address}'`]) {
        assert.deepEqual(names(line), ['https://***@host.example.invalid'], line);
        hidden(line, 'made', 'up%40', 'up@');
      }
    }
  }
});

test('an encoded address between apostrophes gives its own host', () => {
  for (const quote of ["'", '`']) {
    const line = `url ${quote}https%3A%2F%2Fa.example.invalid${quote} by ${quote}someone%40b.example.invalid${quote}`;
    assert.deepEqual(names(line), ['https://a.example.invalid'], line);
  }
  assert.deepEqual(names("url https%3A%2F%2Fme%40a.example.invalid'"), ['https://***@a.example.invalid']);
});

test('an encoded address ends at "&" or "#", and a broken code stays as written', () => {
  assert.equal(shownOf('u=https%3A%2F%2Fa.example.invalid%2Fx&v=%41#%42'), 'u=https://a.example.invalid/x&v=%41#%42');
  assert.doesNotThrow(() => read('https%3A%2F%2Fa%ZZ'));
  assert.deepEqual(read('https%3A%2F%2Fa%ZZ'), { places: [], leftOut: 0 });
});

test('another sign-in name than "git" is hidden in the place and in the line', () => {
  const line = '  remote: deploy@example.invalid:a/b.git';
  assert.deepEqual(read(line).places, [{ place: '***@example.invalid:', lines: 1, first: 'remote: ***@example.invalid:a/b.git' }]);
  hidden(line, 'deploy');
  const git = '  remote: git@example.invalid:a/b.git';
  assert.deepEqual(read(git).places, [{ place: 'git@example.invalid:', lines: 1, first: git.trim() }]);
  assert.deepEqual(names('git@localhost:repo'), ['git@localhost:']);
});

test('a package and its version is not taken for a sign-in name and a host', () => {
  for (const line of ['left-pad@npm:1.3.0', '@scope/x@npm:^1.0.0', 'lodash@4.17.21:', 'a@workspace:packages/a', 'a@file:../a', 'foo@1.0.0(bar@2.0.0):']) {
    assert.deepEqual(names(line), [], line);
  }
  assert.deepEqual(names('"thing@github:someone/thing":'), ['github:']);
});

test('a password with an apostrophe or a backtick is hidden, and the host is named', () => {
  for (const password of ["made'up", 'made`up', "'madeup", "12'made"]) {
    const line = `"resolved": "https://someone:${password}@a.example.invalid/x"`;
    assert.deepEqual(read(line).places, [{ place: 'https://***@a.example.invalid', lines: 1, first: '"resolved": "https://***@a.example.invalid/x"' }], password);
    hidden(line, 'made', 'someone');
  }
});

test('an address between apostrophes gives its own host', () => {
  for (const address of ['https://a.example.invalid', 'https://a.example.invalid:8080', 'https://a.example.invalid:x']) {
    assert.deepEqual(names(`url '${address}' by someone@b.example.invalid`), [address]);
  }
});

test('a port and a path with an "@" keep their place and their line', () => {
  for (const [line, place] of [
    ['http://localhost:4873/@scope/x.tgz', 'http://localhost:4873'],
    ["'http://localhost:4873/@scope/x.tgz'", 'http://localhost:4873'],
    ['https://registry.example.invalid:8080/a/b@1.2.3.tgz', 'https://registry.example.invalid:8080'],
  ] as const) assert.deepEqual(read(line).places, [{ place, lines: 1, first: line }]);
});

test('very long lines are each judged within a second', () => {
  const many = (part: string) => part.repeat(Math.ceil(500_000 / part.length));
  for (const line of [many('https%3A%2F%2F'), many('a@b.c:'), many(',a@b.c:'), many("https%3A%2F%2Fa'"), many("'https%3A%2F%2Fa',"), `${many("https%3A%2F%2Fa'")}%40`, `https://a:${many("'")}`, many("https://a:x'")]) {
    const start = performance.now();
    read(line);
    assert.ok(performance.now() - start < 1000, line.slice(0, 40));
  }
});

const encoded = (rest: string) => yarn(`https%3A%2F%2F${rest}`);

test('in an encoded address a sign-in part with a "/", "?" or "#" ends at "%40", not at a port that looks so', () => {
  for (const sign of [
    'me%3A12%2Fx', 'me%3A12%3Fx', 'me%3A12%23x', 'me%3A12%2Fx%2Fz', 'me%3A%2Fx', 'me%3A12%2Fx%40y',
    'me%3a12%2fx', 'ab%2Fcd%2Fef', 'ab%3Fcd',
  ]) {
    const line = encoded(`${sign}%40host.example.invalid%2Fa.tgz`);
    assert.deepEqual(read(line).places, [{ place: 'https://***@host.example.invalid', lines: 1, first: 'resolution: "a@npm:1.0.0::__archiveUrl=https://***@host.example.invalid/a.tgz"' }], sign);
  }
  assert.deepEqual(names(encoded('me%3A12%2Fx%40localhost%3A4873%2Fa')), ['https://***@localhost:4873']);
});

test('in an encoded address a port and a path with an "@" keep their place and their line', () => {
  for (const [rest, shown] of [
    ['localhost%3A4873%2F%40scope%2Fx.tgz', 'localhost:4873/@scope/x.tgz'],
    ['verdaccio%3A4873%2F%40socket.io%2Fx.tgz', 'verdaccio:4873/@socket.io/x.tgz'],
    ['verdaccio%3A4873%2Fa%2Fb%401.2.3.tgz', 'verdaccio:4873/a/b@1.2.3.tgz'],
    ['registry.example.invalid%3A8080%2Fa%2Fb%40other.example.invalid', 'registry.example.invalid:8080/a/b@other.example.invalid'],
    ['10.0.0.1%3A80%2Fa%2Fb%40other.example.invalid', '10.0.0.1:80/a/b@other.example.invalid'],
    ['%5B%3A%3A1%5D%3A80%2Fa%2Fb%40other.example.invalid', '[::1]:80/a/b@other.example.invalid'],
  ] as const) {
    const place = `https://${shown.slice(0, shown.indexOf('/'))}`;
    assert.deepEqual(read(encoded(rest)).places, [{ place, lines: 1, first: `resolution: "a@npm:1.0.0::__archiveUrl=https://${shown}"` }], rest);
  }
});

test('a code that cannot be decoded leaves the rest of the address decoded, the host named and the secrets hidden', () => {
  for (const [rest, place] of [
    ['host.example.invalid%2F%E9%2Fa.tgz', 'https://host.example.invalid'],
    ['me%3Amade-up%40host.example.invalid%2F%E9', 'https://***@host.example.invalid'],
    ['me%3Amade%E9up%40host.example.invalid%2Fa', 'https://***@host.example.invalid'],
    ['me%3A12%2Fmade-up%40host.example.invalid%2F%C3', 'https://***@host.example.invalid'],
    ['host.example.invalid%2F%ED%A0%80%3F_authToken%3Dmade-up', 'https://host.example.invalid'],
    ['host.example.invalid%2F%ZZ%3Ftoken%3Dmade-up', 'https://host.example.invalid'],
    ['me%3Amade-up%40a%ZZ', 'https://***@a%zz'],
  ] as const) {
    assert.deepEqual(names(encoded(rest)), [place], rest);
    hidden(encoded(rest), 'made');
  }
  assert.equal(shownOf(encoded('host.example.invalid%2F%C3%A9%2F%E9')), 'resolution: "a@npm:1.0.0::__archiveUrl=https://host.example.invalid/é/%E9"');
});

test('many addresses that reach one far "@", and long runs of ":", are read within a second', () => {
  const lines = [
    `${"https://a:x'".repeat(20_000)}@host`,
    `${'https://a:x/'.repeat(20_000)}@host`,
    // A long host after the "@" must not be read and copied again for each "://".
    `${"https://a:x'".repeat(20_000)}@${'h'.repeat(20_000)}`,
    `${'https://a:x/'.repeat(20_000)}@${'h'.repeat(20_000)}`,
    `https://a${':'.repeat(200_000)}b`,
    `https://${':x'.repeat(100_000)}]`,
    `https%3A%2F%2Fa%2F${'x%40'.repeat(100_000)}`,
  ];
  for (const line of lines) {
    const start = performance.now();
    read(line);
    assert.ok(performance.now() - start < 1000, line.slice(0, 40));
  }
});
