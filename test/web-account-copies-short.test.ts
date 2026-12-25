// "Safety copies" is short (web/src/screens/account/SafetyCopies.tsx): "Make a copy now" stands above the lists, and the
// copies made before a put-back are folded away with their number.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { byText, createElement, json, mount, press } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SafetyCopies } = await import('../web/src/screens/account/SafetyCopies.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const at = (day: number) => new Date(new Date().getFullYear(), 8, day, 9, 0).getTime();
const TITLE = 'Made before a copy was put back';
const PUT = 'Put this copy back';
const daily = { name: 'vibmngr-daily.db', bytes: 1000, made: at(15) };
const asked = { name: 'vibmngr-asked.db', bytes: 1000, made: at(14), why: 'asked' };
const kept = { name: 'vibmngr-kept-before-restore.db', bytes: 1000, made: at(13), why: 'restore' };
const older = { name: 'vibmngr-older-before-restore.db', bytes: 1000, made: at(12), why: 'restore' };
const FULL = { daily: [daily], manual: [asked, kept, older], last_error: null };

async function screen(t: TestContext, data: object = FULL, mode: 'simple' | 'advanced' = 'simple') {
  const m = await mount(t, () => createElement(MemoryRouter, { children: createElement(SafetyCopies) }));
  await act(async () => { setMe({ user: { id: 'u1', name: 'Owner' }, mode, setup: 'guided' }); });
  m.net.on('GET /api/backups', () => data);
  await press(byText(m.box, 'button', 'Try again'));
  await m.settle();
  return m;
}

const nodes = (m: Mounted) => m.box.all() as Node_[];
const folds = (m: Mounted) => nodes(m).filter((n) => n.nodeName === 'DETAILS');
const list = (m: Mounted, label: string) => nodes(m).find((n) => n.nodeName === 'UL' && n.attributes['aria-label'] === label)!;
const inFold = (n: Node_) => { for (let x: any = n; x; x = x.parentNode) if (x.nodeName === 'DETAILS') return true; return false; };
const active = () => (globalThis as any).document.activeElement as Node_ | null;

/** Where the node stands on the page, counted in the order it is read. */
const place = (m: Mounted, found: (n: Node_) => boolean) => { const i = nodes(m).findIndex(found); assert.ok(i >= 0); return i; };
const firstList = (m: Mounted) => place(m, (n) => n.nodeName === 'UL');
const button = (m: Mounted) => place(m, (n) => n.nodeName === 'BUTTON' && n.textContent === 'Make a copy now');

test('Make a copy now and the line after a good copy come before the lists', async (t) => {
  const m = await screen(t);
  m.net.on('POST /api/backups', () => ({ ok: true, name: asked.name }));
  assert.ok(button(m) < firstList(m));
  await press(byText(m.box, 'button', 'Make a copy now'));
  await m.settle();
  assert.ok(place(m, (n) => n.attributes.role === 'status' && n.textContent === 'A safety copy was made.') < firstList(m));
});

test('a refusal comes before the lists', async (t) => {
  const m = await screen(t);
  m.net.on('POST /api/backups', () => json(500, { error: 'VibMngr could not make a safety copy.' }));
  await press(byText(m.box, 'button', 'Make a copy now'));
  await m.settle();
  assert.ok(place(m, (n) => n.attributes.role === 'alert') < firstList(m));
});

test('the copies made before a put-back are folded away with their number, the others are not', async (t) => {
  const m = await screen(t);
  assert.equal(folds(m).length, 1);
  assert.equal('open' in folds(m)[0]!.attributes, false);
  const summary = nodes(m).find((n) => n.nodeName === 'SUMMARY')!;
  assert.equal(summary.textContent, `${TITLE} 2`);
  assert.match(summary.attributes.class ?? '', /\bmin-h-target\b/);
  assert.equal(nodes(m).filter((n) => /^H\d$/.test(n.nodeName) && n.textContent === TITLE).length, 1);
  assert.equal(inFold(list(m, TITLE)), true);
  assert.equal(inFold(list(m, 'Made every day')), false);
  assert.equal(inFold(list(m, 'Made when you asked')), false);
});

test('a copy put back from a group closed before the answer opens it and takes the keyboard', async (t) => {
  const m = await screen(t);
  let answer!: () => void;
  m.net.on(`POST /api/backups/manual/${kept.name}/restore`, () => new Promise<object>((done) => {
    answer = () => done({ ok: true, kept: 'vibmngr-next-before-restore.db', note: { code: 'copy_back_done', tech: 'put back', plain: 'Put back.' } });
  }));
  const fold = folds(m)[0]!;
  fold.attributes.open = '';
  const row = () => nodes(m).find((n) => n.attributes['data-copy'] === `manual/${kept.name}`)!;
  assert.ok(row().textContent.includes(PUT));
  await press(row());
  delete fold.attributes.open;
  await act(async () => { answer(); });
  await act(async () => new Promise<void>((done) => setTimeout(done, 120)));
  await m.settle();
  assert.equal('open' in folds(m)[0]!.attributes, true);
  assert.ok(active() === row(), 'the keyboard is on the row of the copy that was put back');
});

test('without such copies nothing is folded', async (t) => {
  const m = await screen(t, { daily: [daily], manual: [asked], last_error: null });
  assert.equal(folds(m).length, 0);
  assert.equal(m.view().includes(TITLE), false);
});

test('Advanced shows the file names in all three groups', async (t) => {
  const m = await screen(t, FULL, 'advanced');
  assert.ok(list(m, 'Made every day').textContent.includes(daily.name));
  assert.ok(list(m, 'Made when you asked').textContent.includes(asked.name));
  assert.ok(list(m, TITLE).textContent.includes(kept.name));
});
