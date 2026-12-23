// The mock, the checked half: two to five harmless screens make one locked page that is clicked without scripts, anything else
// is refused with a reason that holds none of its text.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkMock, lockedMock } from '../shared/locked-mock.ts';
import type { Mock, MockAdded, MockScreen } from '../shared/locked-mock.ts';

const SECRET = 'zebrawords';
const screen = (id: string, html = `<main><h1>${id}</h1><p id="${id}-note">${SECRET}</p></main>`, title = `The ${id}`): MockScreen => ({ id, title, html });
const mock = (over: Partial<Mock> = {}): Mock => ({ css: 'p { margin: 0 }', screens: [screen('home'), screen('list')], added: [], ...over });
/** The first screen with this html, the second as usual. */
const withHtml = (html: string, over: Partial<Mock> = {}) => mock({ screens: [screen('home', html), screen('list')], ...over });
const withScreen = (over: Partial<MockScreen>) => mock({ screens: [{ ...screen('home'), ...over }, screen('list')] });
const added = (part = 'home-note', on = 'home', text = 'A note.'): MockAdded => ({ screen: on, part, text });

const passes = (m: Mock, label = '') => assert.deepEqual(checkMock(m), { ok: true }, label);
const refused = (m: Mock, label: string) => {
  const result = checkMock(m);
  assert.equal(result.ok, false, `${label} got through`);
  const { why } = result as { why: string };
  assert.ok(why.length > 0 && why.length < 90, why);
  assert.ok(!why.includes(SECRET), `the reason repeats the mock: ${why}`);
  assert.throws(() => lockedMock({ title: 'x', mock: m, removed: [] }), (e: Error) => /locked page refused/.test(e.message) && !e.message.includes(SECRET), label);
};

test('a mock of two and of five screens passes, and so does everything at its limit', () => {
  passes(mock());
  passes(mock({ screens: ['a', 'b', 'c', 'd', 'e'].map((id) => screen(id)) }));
  passes(mock({ screens: [screen(`a${'-'.repeat(29)}`), screen('b2', undefined, 't'.repeat(40))] }));
  passes(mock({ css: 'c'.repeat(12000), screens: [screen('home', 'h'.repeat(12000)), screen('list')] }));
  const parts = Array.from({ length: 8 }, (_, i) => `<p id="n${i}">x</p>`).join('');
  passes(withHtml(parts, { added: Array.from({ length: 8 }, (_, i) => added(`n${i}`, 'home', 'a'.repeat(160))) }));
  passes(withHtml('<label for="vm-go-list">Go</label><label for="vm-go-home"><span>Stay</span></label><label for="q">Ask</label><input id="q" type="text"><br></br><hr/><input></input>'));
  passes(withHtml('<textarea><div></textarea><ul><li><button type="button">a</button></li><li><button type="button">b</button></li></ul>'));
  passes(mock({ screens: [screen('vm-a', '<label for="vm-go-vm-a">a</label>'), screen('b')] }));
});

test('the number of screens, their ids and titles, and the lengths are limited', () => {
  refused(mock({ screens: [screen('home')] }), 'one screen');
  refused(mock({ screens: ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => screen(id)) }), 'six screens');
  refused(mock({ css: 'c'.repeat(12001) }), 'long css');
  refused(withHtml('h'.repeat(12001)), 'long html');
  refused(withHtml('  '), 'an empty screen');
  for (const id of ['', '1a', '-a', 'Home', 'a b', 'a_b', `${SECRET}!`, 'a'.repeat(31), 'a"]{}']) refused(withScreen({ id }), `id ${id}`);
  for (const title of ['', '  ', 't'.repeat(41), 'two\nlines', 'two\u2028lines']) refused(withScreen({ title }), `title ${title}`);
  refused(withScreen({ id: 'list' }), 'two ids');
  refused(withScreen({ title: ' the  LIST ' }), 'two titles');
});

test('each screen is held to the rules of a locked page, and every tag is closed on it', () => {
  refused(withHtml(`<script>${SECRET}</script>`), 'a script');
  refused(withHtml(`<a href="${SECRET}">x</a>`), 'a link');
  refused(mock({ css: `@import "${SECRET}";` }), 'css that loads');
  for (const html of [
    `<div>${SECRET}`, `${SECRET}</div>`, '</section>', '<div></section></div>', '<textarea>', '<select>', '<div />', '<table>', '<p><em></p></em>',
    '<button><section><button></button></section></button>', '<select><select></select></select>',
  ]) refused(withHtml(html), html);
});

test('"vm-" is ours, except in a label that opens a screen that is there', () => {
  for (const html of [
    '<p class="vm-screen">x</p>', '<p id="vm-go-home">x</p>', '<p id="vm-x">x</p>', `<p>vm-${SECRET}</p>`, '<input type="radio" name="vm-go">',
    '<p title="vm-go-home">x</p>', '<label class="vm-go-list">x</label>', '<label for="vm-go-gone">x</label>', '<label for="vm-screen-list">x</label>',
    '<label for="vm-go-">x</label>', '<label for="list" for="vm-go-list">x</label>', '<textarea><label for="vm-go-list">x</label></textarea>',
    '<input type="radio" name="&#118;m-go">', '<p class="v&#x6D;&#45screen">x</p>',
  ]) refused(withHtml(html), html);
  refused(mock({ css: '.vm-nav { display: none }' }), 'the css');
  refused(mock({ css: '/* vm- */' }), 'the css, in a comment');
});

test('an id is used once, and every other "for" names one on the same screen', () => {
  refused(mock({ screens: [screen('home', '<p id="a">x</p>'), screen('list', '<p id="a">x</p>')] }), 'the same id on two screens');
  refused(withHtml('<p id="a">x</p><p id="a">y</p>'), 'the same id twice on one screen');
  for (const id of ['', 'a b', 'a.b', 'a&#98;', `${SECRET}]`]) refused(withHtml(`<p id="${id}">x</p>`), `id ${id}`);
  refused(withHtml(`<label for="${SECRET}">x</label>`), 'a for that names nothing');
  refused(withHtml('<label for="list-note">x</label>'), 'a for that names an id on another screen');
});

test('an added part names a screen and an id that is on it, once, with one short line', () => {
  passes(mock({ added: [added(), added('list-note', 'list')] }));
  refused(mock({ added: [added('home-note', 'gone')] }), 'no such screen');
  refused(mock({ added: [added('home-note', 'list')] }), 'on another screen');
  refused(mock({ added: [added(SECRET)] }), 'only words on the screen');
  refused(withHtml('<p title="note">id="note"</p>', { added: [added('note')] }), 'an id written as words');
  refused(withHtml('<textarea><p id="note"></p></textarea>', { added: [added('note')] }), 'an id inside a textarea');
  refused(mock({ added: [added(), added('home-note', 'home', 'Again.')] }), 'twice');
  for (const text of ['', ' ', 'a'.repeat(161), `two\n${SECRET}`]) refused(mock({ added: [added('home-note', 'home', text)] }), `text ${text}`);
  const parts = Array.from({ length: 9 }, (_, i) => `<p id="n${i}">x</p>`).join('');
  refused(withHtml(parts, { added: Array.from({ length: 9 }, (_, i) => added(`n${i}`)) }), 'nine');
});

test('the finished page is locked, has one input and one label per screen, and shows only the chosen screen', () => {
  const screens = [screen('home', '<p id="extra">x</p><p id="other">y</p><label for="vm-go-list">Go</label>', 'Tom\'s "<home>"'), screen('list')];
  const page = lockedMock({ title: 'A <title>', mock: mock({ css: '.mine { margin: 0 }', screens, added: [added('extra'), added('other')] }), removed: ['extra'] });
  assert.match(page, /^<!doctype html>\n<html lang="en">\n<head>\n<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">\n/);
  assert.doesNotMatch(page, /<script|<a[\s>]|<link|href=|src=|:\/\//i);

  const inputs = page.match(/<input [^>]*>/g)!;
  assert.deepEqual(inputs.map((i) => /type="radio" class="vm-go" name="vm-go" id="([^"]*)"/.exec(i)![1]), ['vm-go-home', 'vm-go-list']);
  assert.deepEqual(inputs.map((i) => / checked>$/.test(i)), [true, false]);
  assert.doesNotMatch(inputs.join(), /hidden|disabled|tabindex/);
  const nav = /<nav class="vm-nav" aria-label="Screens">([\s\S]*?)<\/nav>/.exec(page)![1]!;
  assert.deepEqual([...nav.matchAll(/<label for="([^"]*)">([^<]*)<\/label>/g)].map((m) => [m[1], m[2]]),
    [['vm-go-home', 'Tom&#39;s &#34;&#60;home&#62;&#34;'], ['vm-go-list', 'The list']]);
  assert.equal(page.match(/<section class="vm-screen" id="vm-screen-(home|list)"/g)!.length, 2);
  assert.ok(page.indexOf(inputs[1]!) < page.indexOf('<section'), 'the inputs stand before the screens');

  assert.ok(page.includes('.vm-screen{display:none!important}'));
  for (const id of ['home', 'list']) assert.ok(page.includes(`[id="vm-go-${id}"]:checked~[id="vm-screen-${id}"]{display:block!important}`), id);
  // Ours stand first, in a layer, so that the model's "!important" cannot beat them.
  assert.ok(page.indexOf('@layer vm-own{') < page.indexOf('.mine'));
  assert.doesNotMatch(/input\.vm-go\{([^}]*)\}/.exec(page)![1]!, /display:none|visibility:hidden/);
  assert.ok(page.includes('[id="extra"]{display:none!important}'));
  assert.ok(page.includes('[id="other"]{outline:2px dashed currentColor!important;outline-offset:2px}'));
  assert.ok(!page.includes('[id="extra"]{outline') && !page.includes('[id="other"]{display'));
});

test('a mock that is not ok and a removed part that was not added both throw', () => {
  assert.throws(() => lockedMock({ title: 'x', mock: mock({ screens: [] }), removed: [] }), /locked page refused/);
  for (const part of [SECRET, 'list-note']) {
    assert.throws(() => lockedMock({ title: 'x', mock: mock({ added: [added()] }), removed: [part] }),
      (e: Error) => /locked page refused/.test(e.message) && !e.message.includes(part));
  }
});

test('a mock at the size limits is judged quickly', () => {
  const fill = (unit: string) => unit.repeat(Math.floor(12000 / unit.length));
  const big = (html: string, css = fill('/*')) => mock({ css, screens: ['a', 'b', 'c', 'd', 'e'].map((id) => screen(id, html)) });
  const nestedButtons = `${'<div>'.repeat(1000)}${'<button></button>'.repeat(400)}`;
  for (const html of [fill('<div>'), fill('</p>'), fill('<p></p>'), nestedButtons, fill('<br title="&#1">'), fill('vm-'), fill('<p class="&#">x</p>'), fill('<input>')]) {
    const started = performance.now();
    checkMock(big(html));
    assert.ok(performance.now() - started < 1000, `${html.slice(0, 20)}: ${performance.now() - started} ms`);
  }
});
