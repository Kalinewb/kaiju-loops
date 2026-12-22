// The top bar says when each usage window resets, in plain words.
process.env.TZ = 'UTC';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryRouter } from 'react-router-dom';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { createElement, find, mount } from './helpers/web-harness.ts';
import type { Mounted } from './helpers/web-harness.ts';
import { resetLine } from '../shared/meter-reset.ts';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { ErrorBoundary } = await import('../web/src/app/error-screen.tsx');
const { markStale } = await import('../web/src/lib/resource.ts');

type Answer = () => Response | object;

async function bar(t: TestContext, answer: Answer) {
  const m = await mount(t, () => createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: ['/now'] }), children: createElement(ErrorBoundary, { children: createElement(App) }) }));
  m.net.on('GET /api/meters', answer);
  await act(async () => markStale());
  await m.settle();
  return m;
}
const header = (m: Mounted) => find(m.box, (n) => n.nodeName === 'HEADER')!;

const NOW = Date.UTC(2026, 11, 22, 10, 0); // Tue 22 Dec 2026 10:00

test('resetLine: null stays null', () => {
  assert.equal(resetLine(null, NOW), null);
});

test('resetLine: the same day gives the time only, zero padded', () => {
  assert.equal(resetLine(Date.UTC(2026, 11, 22, 14, 30), NOW), 'resets 14:30');
  assert.equal(resetLine(Date.UTC(2026, 11, 22, 10, 5), NOW), 'resets 10:05');
});

test('resetLine: another day gives weekday, date, month and time', () => {
  assert.equal(resetLine(Date.UTC(2026, 11, 28, 15, 0), NOW), 'resets Mon 28 Dec 15:00');
  assert.equal(resetLine(Date.UTC(2027, 0, 4, 9, 5), NOW), 'resets Mon 4 Jan 09:05');
});

test('resetLine: a time that is not after now gives null', () => {
  assert.equal(resetLine(NOW, NOW), null);
  assert.equal(resetLine(NOW - 1000, NOW), null);
});

test('a window with a reset time shows it right after its figure in the header', async (t) => {
  const at = Date.now() + 3 * 86_400_000;
  const m = await bar(t, () => ({ week: { usedPct: 66, resetsAt: at }, fiveHour: null }));
  const text = header(m).textContent;
  assert.ok(text.includes('Week 66%'));
  assert.ok(text.includes('resets '));
  assert.ok(text.indexOf('Week 66%') < text.indexOf('resets '));
});

test('a window without a reset time shows no reset text', async (t) => {
  const m = await bar(t, () => ({ week: { usedPct: 66, resetsAt: null }, fiveHour: null }));
  assert.ok(header(m).textContent.includes('Week 66%'));
  assert.equal(header(m).textContent.includes('resets'), false);
});
