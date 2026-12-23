// The line of a card on Now (docs/design/screens.md, Four appearances): in E-ink a solid line moves, a dashed one waits
// and a double one failed. The server says which, the board sets it, and the style holds in E-ink only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { act } from 'react';
import type { TestContext } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { createElement, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { T0, addTask, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import { setPhase } from '../server/engine/apply.ts';
import type { PhaseName } from '../shared/flow.ts';
import type { BoardCard } from '../shared/board.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { Mode } from '../shared/api.ts';

const { Board } = await import('../web/src/screens/now/Board.tsx');

const NOW = T0 + 60 * 60_000;
const DAY = T0 - 10 * 60 * 60_000;

async function server(t: TestContext) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  const machine = joinMachine(s.db);
  seedProject(s.db, machine.machine_id);
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  const lines = async () => {
    const r = await s.call('GET', `/api/now?since=${DAY}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return Object.fromEntries((r.json as NowAnswer).cards.map((c) => [c.id, c.line ?? 'none']));
  };
  return { ...s, lines };
}
const phase = (db: DatabaseSync, id: string, name: PhaseName, cause = false) =>
  setPhase(db, { id, project_id: 'p1' }, { phase: name, ...(cause && { cause: { code: name, params: {} } }) }, NOW - 60_000);
const attempt = (db: DatabaseSync, id: string, n: number, failed: boolean, ended = true) =>
  db.prepare('INSERT INTO attempts (id, task_id, n, started_at, ended_at, outcome, fail_code, fail_tech, fail_plain) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(`${id}-a${n}`, id, n, T0, ended ? T0 + n : null, ended && failed ? 'checks_failed' : null,
      ...(failed ? ['checks_failed', 'Attempt failed: npm test (exit 1)', 'The attempt did not pass.'] : [null, null, null]));

test('GET /api/now says for each card whether its task moves, waits or failed', async (t) => {
  const s = await server(t);
  ['building', 'tests', 'review', 'merging', 'ready', 'tests', 'review', 'ready', 'ready', 'merged']
    .forEach((stage, i) => addTask(s.db, `N-${i + 1}`, i + 1, { stage }));
  phase(s.db, 'N-1', 'building'); phase(s.db, 'N-2', 'tests'); phase(s.db, 'N-3', 'review'); phase(s.db, 'N-4', 'merging');
  phase(s.db, 'N-6', 'waiting_tests', true); phase(s.db, 'N-7', 'waiting_limit', true);
  s.db.prepare("UPDATE tasks SET assignee_owner=1 WHERE id='N-8'").run();
  attempt(s.db, 'N-9', 1, true);
  s.db.prepare("UPDATE tasks SET merged_at=? WHERE id='N-10'").run(T0);
  attempt(s.db, 'N-10', 1, true);
  assert.deepEqual(await s.lines(), {
    'N-1': 'moving', 'N-2': 'moving', 'N-3': 'moving', 'N-4': 'moving',
    'N-5': 'waiting', 'N-6': 'waiting', 'N-7': 'waiting', 'N-8': 'waiting',
    'N-9': 'failed', 'N-10': 'none',
  });
  // The next attempt is at work: the last failure no longer decides the line.
  s.db.prepare("UPDATE tasks SET stage='building' WHERE id='N-9'").run();
  phase(s.db, 'N-9', 'building'); attempt(s.db, 'N-9', 2, false, false);
  assert.equal((await s.lines())['N-9'], 'moving');
});

test('a task that waits for its tests while its computer is away is waiting', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-1', 1, { stage: 'tests' });
  phase(s.db, 'N-1', 'waiting_tests', true);
  s.db.prepare("UPDATE machines SET state='asleep', last_seen_at=?").run(T0);
  assert.equal((await s.lines())['N-1'], 'waiting');
});

const LINES = ['moving', 'waiting', 'failed', undefined] as const;
const cards = (withLine: boolean): BoardCard[] => LINES.map((line, i) => ({
  id: `N-${i + 1}`, stage: 'tests', priority: 'medium', title: `Title of N-${i + 1}`, projectName: 'Notch',
  status: { tech: 'tests running', plain: 'The tests are running.' }, ...(line === 'failed' && { problem: { tech: 'exit 1', plain: 'It did not pass.' } }),
  ...(withLine && line && { line }),
}));

/** The card buttons of one board per list, drawn side by side on one page. */
async function drawn(t: TestContext, lists: BoardCard[][], mode: Mode, width: number) {
  const m = await mount(t, () => createElement('div', null, ...lists.map((list, i) => createElement(Board, { key: i, cards: list, onOpen: () => {}, since: DAY }))), { me: null, width });
  const { setMe } = await import('../web/src/lib/me.ts');
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }));
  return (m.box.all() as Node_[]).filter((n) => n.nodeName === 'BUTTON' && n.textContent.includes('Title of'));
}

for (const mode of ['simple', 'advanced'] as const) {
  for (const [screen, width] of [['wide', 1200], ['narrow', 390]] as const) {
    test(`a card carries its line, and keeps its words, on a ${screen} screen in ${mode} mode`, async (t) => {
      const buttons = await drawn(t, [cards(true), cards(false)], mode, width);
      assert.equal(buttons.length, 2 * LINES.length);
      const withLine = buttons.slice(0, LINES.length), without = buttons.slice(LINES.length);
      assert.deepEqual(withLine.map((b) => b.attributes['data-state']), [...LINES]);
      assert.equal('data-state' in withLine[3]!.attributes, false);
      assert.equal(without.some((b) => 'data-state' in b.attributes), false);
      assert.deepEqual(without.map((b) => b.textContent), withLine.map((b) => b.textContent));
    });
  }
}

test('each line has its rule in E-ink and none outside it', () => {
  const css = readFileSync(new URL('../web/src/styles/index.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  for (const line of ['moving', 'waiting', 'failed']) {
    const selectors = css.match(new RegExp(`[^{};]*\\[data-state="${line}"\\][^{};]*(?=\\{)`, 'g')) ?? [];
    assert.ok(selectors.length > 0, `no rule for ${line}`);
    for (const s of selectors) for (const one of s.split(',')) assert.match(one.trim(), /^\.t-eink /, one);
  }
});
