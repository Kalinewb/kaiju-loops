// Now around the board: the failing main line, the figures with their causes and the team's moves, in both modes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { byText, createElement, find, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { CAUSE_UNKNOWN, moveTime, newestFirst, nowFigures } from '../shared/now-status.ts';
import type { NowFigures, RedMain, TeamMove } from '../shared/now-status.ts';
import { words } from '../shared/words.ts';
import { APPEARANCES } from '../shared/api.ts';
import type { Mode } from '../shared/api.ts';

const { Status } = await import('../web/src/screens/now/Status.tsx');

const START = new Date(2026, 11, 20).getTime();
const at = (h: number, m: number, day = 20) => new Date(2026, 11, day, h, m).getTime();

const red = (projectName: string): RedMain => ({
  projectName,
  status: words('red_main_development', { project: projectName, since: '01:22', failing: 2 }),
  why: { tech: 'qml_errors failed; repair N-154', plain: 'Two checks find errors on screen. The repair is being built.' },
});

const figures = (more: Partial<NowFigures> = {}): NowFigures => ({
  atWork: 1, engineers: 6, idle: { tech: 'no ready task', plain: 'No task is ready to be built.' },
  tests: { count: 6, cause: { tech: 'test_slots=1 avg=43m', plain: 'One test run takes about 43 minutes and only one runs at a time.' } },
  slot: { count: 1, cause: words('waiting_overlap') },
  mergedToday: 4, ...more,
});

const move = (n: number, when: number): TeamMove => ({ at: when, text: { tech: `N-${n} merged sha=abc`, plain: `Move number ${n}` } });
const moves = (n: number) => Array.from({ length: n }, (_, i) => move(i + 1, at(10, i + 1)));

interface Opts { mode?: Mode; saved?: Record<string, string>; red?: RedMain[]; figures?: NowFigures; moves?: TeamMove[] }
async function status(t: TestContext, o: Opts = {}) {
  const m = await mount(t, () => createElement(Status, { red: o.red ?? [red('Notch')], figures: o.figures ?? figures(), moves: o.moves ?? moves(2), since: START }), { me: null, saved: o.saved });
  const { setMe } = await import('../web/src/lib/me.ts');
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'guided' }));
  return m;
}
const all = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
const failed = (box: Node_) => (box.all() as Node_[]).filter((n) => n.attributes['data-state'] === 'failed');

test('figures: the four of the design, a cause on each one that waits', () => {
  const f = nowFigures(figures());
  assert.deepEqual(f.map((x) => `${x.label} ${x.value}`), ['Engineers at work 1 of 6', 'Waiting for the tests 6', 'Waiting for a slot 1', 'Merged today 4']);
  assert.deepEqual(f.map((x) => x.cause !== undefined), [false, true, true, false]);
});

test('figures: nobody at work says why, and nothing waiting needs no cause', () => {
  const quiet = { count: 0, cause: { tech: '', plain: '' } };
  const f = nowFigures(figures({ atWork: 0, tests: quiet, slot: quiet }));
  assert.equal(f[0].cause?.plain, 'No task is ready to be built.');
  assert.deepEqual(f.slice(1).map((x) => x.cause), [undefined, undefined, undefined]);
});

test('figures: an empty cause is never shown as a bare wait', () => {
  const empty = { tech: ' ', plain: '' };
  const f = nowFigures(figures({ atWork: 0, idle: empty, tests: { count: 2, cause: empty }, slot: { count: 1, cause: empty } }));
  for (const x of f.slice(0, 3)) assert.deepEqual(x.cause, { tech: CAUSE_UNKNOWN.tech, plain: CAUSE_UNKNOWN.plain });
});

test('moves: newest first, ties keep their order, and the input is left alone', () => {
  const given = [move(1, at(9, 0)), move(2, at(11, 0)), move(3, at(9, 0))];
  assert.deepEqual(newestFirst(given).map((m) => m.text.plain), ['Move number 2', 'Move number 1', 'Move number 3']);
  assert.equal(given[0].text.plain, 'Move number 1');
});

test('moves: today shows the time, an older day shows its date too', () => {
  assert.equal(moveTime(START, START), '00:00');
  assert.equal(moveTime(at(16, 3), START), '16:03');
  assert.equal(moveTime(at(23, 59, 19), START), '19 Dec 23:59');
});

test('the failing main line: a word, the cause, and "Why?" opens the explanation', async (t) => {
  const m = await status(t);
  assert.equal(failed(m.box).length, 1);
  assert.match(failed(m.box)[0].textContent, /^FailedNotch: the tests fail on its main line since 01:22\. 2 checks fail\./);
  assert.equal(m.view().includes('Two checks find errors'), false);
  const why = byText(m.box, 'button', 'Why?')!;
  assert.equal(why.attributes['aria-expanded'], 'false');
  await press(why);
  assert.match(m.view(), /Two checks find errors on screen\. The repair is being built\./);
  assert.equal(m.view().includes('N-154'), false);
  await press(byText(m.box, 'button', 'Show technical detail'));
  assert.match(m.view(), /repair N-154/);
});

test('two failing projects share one red box, and none shows no line at all', async (t) => {
  const two = await status(t, { red: [red('Notch'), red('Corners')] });
  assert.equal(failed(two.box).length, 1);
  assert.match(two.view(), /Notch: the tests fail.*Corners: the tests fail/);
});

test('every main line fine: no red line and no "Why?"', async (t) => {
  const m = await status(t, { red: [] });
  assert.equal(failed(m.box).length, 0);
  assert.equal(byText(m.box, 'button', 'Why?'), undefined);
  assert.match(m.view(), /^Engineers at work 1 of 6/);
});

test('Simple: plain wording only, on the line, the figures and the moves', async (t) => {
  const m = await status(t);
  assert.match(m.view(), /Waiting for the tests 6One test run takes about 43 minutes/);
  assert.match(m.view(), /Waiting for a slot 1Waiting because another task/);
  assert.match(m.view(), /10:02 · Move number 2.*10:01 · Move number 1/);
  for (const hidden of ['test_slots', 'sha=', 'N-1', 'main line red']) assert.equal(m.view().includes(hidden), false, hidden);
});

test('Advanced: the technical wording and ids', async (t) => {
  const m = await status(t, { mode: 'advanced' });
  assert.match(m.view(), /Notch: main line red since 01:22 · 2 check\(s\) fail/);
  assert.match(m.view(), /Waiting for the tests 6test_slots=1 avg=43m/);
  assert.match(m.view(), /10:02 · N-2 merged sha=abc/);
  assert.equal(m.view().includes('Move number'), false);
});

test('no moves says so', async (t) => {
  const none = await status(t, { moves: [] });
  assert.match(none.view(), /No moves yet\. What the team does shows here\./);
});

test('a long feed: the five newest and "and N more"', async (t) => {
  const m = await status(t, { moves: moves(8) });
  const items = all(m.box, 'P').filter((p) => p.textContent.includes('Move number'));
  assert.equal(items.length, 5);
  assert.match(items[0].textContent, /Move number 8/);
  assert.match(m.view(), /and 3 more$/);
});

test('E-ink: the feed is paged five at a time instead of cut off', async (t) => {
  const m = await status(t, { moves: moves(7), saved: { 'vibmngr-appearance': 'eink' } });
  assert.match(m.view(), /Page 1 of 2/);
  assert.equal(m.view().includes(' more'), false);
  await press(byText(m.box, 'button', 'Next page'));
  assert.match(m.view(), /10:02 · Move number 2.*10:01 · Move number 1/);
});

for (const appearance of APPEARANCES) {
  test(`${appearance}: the state has its word and every button is 44 px`, async (t) => {
    const m = await status(t, { saved: { 'vibmngr-appearance': appearance } });
    assert.match(failed(m.box)[0].textContent, /^Failed/);
    await press(byText(m.box, 'button', 'Why?'));
    const buttons = all(m.box, 'BUTTON');
    assert.ok(buttons.length >= 2);
    for (const b of buttons) assert.ok(/\bmin-h-target\b/.test(b.attributes.class), b.textContent);
    assert.ok(find(m.box, (n) => n.attributes['aria-label'] === 'Figures'));
  });
}

test('the markup holds no raw colour', () => {
  const source = readFileSync(new URL('../web/src/screens/now/Status.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
});
