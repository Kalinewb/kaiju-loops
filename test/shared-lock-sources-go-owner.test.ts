// On a code host where anybody can publish, a go.sum line names the owner as well as the host. Its fields may be split by
// spaces or tabs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { lockSources } from '../shared/lock-sources.ts';

const SUM = 'h1:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWG3hSuFU=';
const line = (path: string, version = 'v1.2.3') => `${path} ${version} ${SUM}`;
const names = (added: string[]) => lockSources(added).places.map((p) => [p.place, p.lines]);
const HOSTS = ['github.com', 'gitlab.com', 'bitbucket.org'];

test('one line of another owner on a shared code host is its own place, listed first', () => {
  for (const host of HOSTS) {
    const usual = Array.from({ length: 30 }, (_, i) => line(`${host}/some/module${i}`));
    const strange = line(`${host}/other/module0`);
    const { places } = lockSources([...usual, strange]);
    assert.deepEqual(places[0], { place: `go module at ${host}/other`, lines: 1, first: strange.slice(0, 200) });
    assert.deepEqual([places[1]!.place, places[1]!.lines, places.length], [`go module at ${host}/some`, 30, 2]);
  }
});

test('capital letters in the host or the owner give the same place', () => {
  for (const host of HOSTS) {
    const upper = host.toUpperCase();
    assert.deepEqual(names([line(`${host}/some/a`), line(`${upper}/some/b`), line(`${host}/SoMe/c/v2`), line(`${upper}/Other/a`)]), [
      [`go module at ${host}/other`, 1], [`go module at ${host}/some`, 3],
    ]);
  }
});

test('other hosts, and a path without an owner, keep the host alone', () => {
  for (const host of ['example.invalid', 'gist.github.com', 'github.com.example.invalid']) {
    assert.deepEqual(names([line(`${host}/some/a`), line(`${host}/other/b`)]), [[`go module at ${host}`, 2]]);
  }
  for (const host of HOSTS) {
    assert.deepEqual(names([line(host), line(`${host}/`), line(`${host}//a`)]), [[`go module at ${host}`, 3]]);
    assert.deepEqual(names([line(`${host}/some`)]), [[`go module at ${host}/some`, 1]]);
    // What could be a sign-in is never made part of a place.
    assert.deepEqual(names([line(`${host}/made-up-token@other/a`), line(`${host}/name:made-up/a`)]), [[`go module at ${host}`, 2]]);
  }
});

test('fields split by tabs or by several spaces are read', () => {
  const split = (a: string, b: string, version = 'v1.2.3') => `github.com/some/a${a}${version}${b}${SUM}`;
  const added = [
    split('\t', '\t'), split('   ', '  '), split(' \t ', '\t\t '), split('\t', ' ', 'v1.0.0/go.mod'),
    split('  ', '\t', 'v1.1.0/go.mod'), `${split('\t', '  ')}\r`, `${split(' ', ' ', 'v1.0.0/go.mod')}\r`,
  ];
  assert.deepEqual(names(added), [['go module at github.com/some', added.length]]);
});

test('a line that begins with a space or a tab, or goes on after the sum, is not counted', () => {
  const good = line('github.com/some/a');
  assert.deepEqual(names([` ${good}`, `\t${good}`, `${good} more`, `${good}\tmore`, `${good}  more\r`]), []);
});

test('very long lines are each read in under one second', () => {
  const long = 'a'.repeat(500_000);
  const gap = (c: string) => c.repeat(500_000);
  const cases: [string, string[]][] = [
    [line(`github.com/${long}`), [`go module at github.com/${long}`.slice(0, 200)]],
    [line(`github.com/some/${'/'.repeat(500_000)}`), ['go module at github.com/some']],
    [`github.com/some/a${gap(' ')}`, []],
    [`github.com/some/a${gap('\t')}`, []],
    [`github.com/some/a${gap(' \t')}v1.2.3`, []],
    [`github.com/some/a v1.2.3${gap('\t')}`, []],
    [`github.com/some/a${gap(' ')}v1.2.3${gap('\t')}${SUM}`, ['go module at github.com/some']],
  ];
  for (const [text, expected] of cases) {
    const start = performance.now();
    const { places } = lockSources([text]);
    assert.ok(performance.now() - start < 1000, `${JSON.stringify(text.slice(0, 40))} took too long`);
    assert.deepEqual(places.map((p) => p.place), expected);
  }
});
