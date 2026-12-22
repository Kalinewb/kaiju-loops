// GET /api/now: the moves limit (MOVES_MAX) is applied after the project filter, so another project's newer
// moves never push a chosen project's moves out. Boundary cases: fewer than, more than, and no project.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { NowAnswer } from '../shared/now.ts';
import { MOVES_MAX } from '../server/routes/now.ts';
import { T0, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const NOW = T0 + 60 * 60_000;
const DAY = T0 - 10 * 60 * 60_000;

async function world(t: { after: (f: () => void) => void }) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id); // p1 'Notch', key N
  s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at) VALUES ('p2','O','Other',?,'development',?)").run(m.machine_id, T0);
  s.db.prepare("INSERT INTO loops (project_id, state, max_attempts, engineers_max) VALUES ('p2','running',3,2)").run();
  s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, body, stage, stage_since, priority, kind, checks, files, created_at, updated_at) VALUES ('O-1','p2',1,'Task O-1','','ready',?,'medium','feature',?,'[]',?,?)")
    .run(T0, JSON.stringify([{ cmd: 'true', expect: 'exit0' }]), T0, T0);
  // Events carry no task, so the tech wording is exactly 'tech <id>'.
  const put = (project: string, from: number, count: number) => {
    for (let i = from; i < from + count; i++) {
      s.db.prepare("INSERT INTO events (id, at, project_id, task_id, actor_kind, kind, text_code, text_tech, text_plain) VALUES (?,?,?,NULL,'system','moved','x',?,?)")
        .run(`${project}-${i}`, T0 + i, project, `tech ${project}-${i}`, `Plain ${project}-${i}.`);
    }
  };
  const moves = async (query = '') => {
    const r = await s.call('GET', `/api/now?since=${DAY}${query}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return (r.json as NowAnswer).moves;
  };
  return { put, moves };
}

const ids = (project: string, from: number, to: number) => { // newest first
  const out: number[] = [];
  for (let i = to; i >= from; i--) out.push(i);
  return { at: out.map((i) => T0 + i), tech: out.map((i) => `tech ${project}-${i}`) };
};

test('a quiet project keeps all 3 of its moves while another project has more than MOVES_MAX newer ones', async (t) => {
  const w = await world(t);
  w.put('p1', 1, 3);
  w.put('p2', 4, MOVES_MAX + 5);
  const want = ids('p1', 1, 3);
  for (const q of ['&project=p1', '&project=N']) {
    const m = await w.moves(q);
    assert.deepEqual(m.map((x) => x.text.tech), want.tech, q);
    assert.deepEqual(m.map((x) => x.at), want.at, q);
  }
});

test('a chosen project with more than MOVES_MAX moves gets exactly MOVES_MAX, its newest, none of the newer other project', async (t) => {
  const w = await world(t);
  w.put('p1', 1, MOVES_MAX + 2);
  w.put('p2', MOVES_MAX + 3, 10);
  const want = ids('p1', 3, MOVES_MAX + 2); // the 2 oldest (1 and 2) are left out
  const m = await w.moves('&project=p1');
  assert.equal(m.length, MOVES_MAX);
  assert.deepEqual(m.map((x) => x.text.tech), want.tech);
  assert.deepEqual(m.map((x) => x.at), want.at);
  assert.ok(m.every((x) => x.text.tech.startsWith('tech p1-')));
});

test('with no project the answer holds MOVES_MAX moves, the newest across both projects', async (t) => {
  const w = await world(t);
  w.put('p1', 1, MOVES_MAX + 2);
  w.put('p2', MOVES_MAX + 3, 10);
  const m = await w.moves();
  assert.equal(m.length, MOVES_MAX);
  const top = ids('p2', MOVES_MAX + 3, MOVES_MAX + 12); // 10 newest are p2's
  const rest = ids('p1', MOVES_MAX + 2 - (MOVES_MAX - 10) + 1, MOVES_MAX + 2); // then the rest of p1, newest first
  // a move of no task names its project (key) when all projects are shown
  assert.deepEqual(m.map((x) => x.text.tech), [...top.tech.map((x) => `O: ${x}`), ...rest.tech.map((x) => `N: ${x}`)]);
  assert.deepEqual(m.map((x) => x.at), [...top.at, ...rest.at]);
});
