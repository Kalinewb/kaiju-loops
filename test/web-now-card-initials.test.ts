// The Now board: each card shows at its bottom right who has the task, as initials in a circle beside the name.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { createElement, find, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { T0, addTask, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import { initials } from '../shared/initials.ts';
import type { BoardCard } from '../shared/board.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { Mode } from '../shared/api.ts';

const { Board } = await import('../web/src/screens/now/Board.tsx');
const START = new Date(2026, 11, 20).getTime();

test('initials: the first letter or digit of the first two words, as capitals', () => {
  assert.equal(initials('Engineer 3'), 'E3');
  assert.equal(initials('Ada'), 'A');
  assert.equal(initials('Security auditor'), 'SA');
  assert.equal(initials('ada de lovelace'), 'AD');
  assert.equal(initials('(QA) tester'), 'QT');
});

test('initials: spaces, two-unit characters, accents, and names with nothing to show', () => {
  assert.equal(initials('  grace \t  hopper  '), 'GH');
  assert.equal(initials('\u{10428}da Byron'), '\u{10400}B'); // a letter that takes two units
  assert.equal(initials('émile zola'), 'ÉZ');
  assert.equal(initials('e\u0301mile'), 'E\u0301'); // the accent stored after its letter stays with it
  assert.equal(initials('- Ada'), 'A');
  assert.equal(initials(''), '');
  assert.equal(initials('() -- !'), '');
});

test('GET /api/now names the person only on a card a person has', async (t) => {
  const s = setup({ app: { now: () => T0 + 60_000 } }); t.after(s.close);
  await s.login();
  seedProject(s.db, joinMachine(s.db).machine_id);
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO people (id, project_id, template, name, model_tier) VALUES ('pe1','p1','engineer','Ada','strong')").run();
  addTask(s.db, 'N-1', 1, { stage: 'ready' });      // nobody
  addTask(s.db, 'N-2', 2, { stage: 'ready' });      // kept by the owner, though a person is recorded
  addTask(s.db, 'N-3', 3, { stage: 'building' });   // Ada
  addTask(s.db, 'N-4', 4, { stage: 'merged' });     // merged today, Ada's
  s.db.prepare("UPDATE tasks SET assignee_owner=1 WHERE id='N-2'").run();
  s.db.prepare("UPDATE tasks SET assignee_person_id='pe1' WHERE id IN ('N-2','N-3','N-4')").run();
  s.db.prepare("UPDATE tasks SET merged_at=? WHERE id='N-4'").run(T0);
  const r = await s.call('GET', `/api/now?since=${T0 - 1000}`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const card = (id: string) => (r.json as NowAnswer).cards.find((c) => c.id === id)!;
  assert.equal(card('N-3').person, 'Ada');
  for (const id of ['N-1', 'N-2', 'N-4']) assert.equal('person' in card(id), false, id);
});

const base = { priority: 'medium' as const, projectName: 'Notch', status: { tech: 'building', plain: 'Being built' } };
const who = (name: string) => ({ tech: `engineer · ${name} · strong`, plain: name });
const cards: BoardCard[] = [
  { ...base, id: 'N-1', stage: 'building', title: 'Title of N-1', person: 'Engineer 3', assignee: who('Engineer 3'),
    problem: { tech: 'tests failed', plain: 'The tests failed' }, stuck: { tech: 'no progress', plain: 'It is not moving' } },
  { ...base, id: 'N-2', stage: 'ready', title: 'Title of N-2', assignee: { tech: 'not assigned', plain: 'Not assigned yet.' } },
  { ...base, id: 'N-3', stage: 'merged', title: 'Title of N-3', mergedAt: START + 1000 },
  { ...base, id: 'N-4', stage: 'tests', title: 'Title of N-4', person: '--', assignee: who('--') },
];

async function board(t: TestContext, mode: Mode) {
  const m = await mount(t, () => createElement(Board, { cards, onOpen: () => {}, since: START }), { me: null });
  const { setMe } = await import('../web/src/lib/me.ts');
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }));
  return (id: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes(`Title of ${id}`))!;
}
const circle = (card: Node_) => find(card, (n) => n.attributes['aria-hidden'] === 'true');
const text = (card: Node_) => find(card, (n) => n.attributes['data-pick'] === 'who has it');

for (const mode of ['simple', 'advanced'] as const) {
  const said = (name: string) => (mode === 'simple' ? name : who(name).tech);

  test(`${mode}: the circle holds the initials beside the name, only for a person`, async (t) => {
    const card = await board(t, mode);
    assert.equal(circle(card('N-1'))!.textContent, 'E3');
    assert.equal(text(card('N-1'))!.textContent, said('Engineer 3'));
    assert.ok(!circle(card('N-2')), 'nobody has it');
    assert.ok(text(card('N-2')));
    assert.ok(!circle(card('N-3')), 'merged');
    assert.ok(!text(card('N-3')));
    assert.ok(!circle(card('N-4')), 'no initials');
    assert.equal(text(card('N-4'))!.textContent, said('--'));
  });

  test(`${mode}: who has it comes after the problem and stuck lines`, async (t) => {
    const card = (await board(t, mode))('N-1').textContent;
    const at = (words: string) => { const i = card.indexOf(words); assert.ok(i >= 0, words); return i; };
    const problem = at(mode === 'simple' ? 'The tests failed' : 'tests failed');
    const stuck = at(mode === 'simple' ? 'It is not moving' : 'no progress');
    assert.ok(problem < stuck && stuck < at('E3') && at('E3') < at(said('Engineer 3')));
  });
}
