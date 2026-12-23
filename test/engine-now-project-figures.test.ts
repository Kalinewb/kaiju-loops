// GET /api/now?project=<id>: the engineers figure and the reason nobody is at work look at that project's loop only.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { NowAnswer } from '../shared/now.ts';
import { words } from '../shared/words.ts';
import { T0, joinMachine, seedProject } from './helpers/engine.ts';
import { giveTeamIfNone } from '../server/engine/team.ts';
import { setup } from './helpers/server.ts';

const NOW = T0 + 60 * 60_000;
const DAY = T0 - 10 * 60 * 60_000;

async function world(t: { after: (f: () => void) => void }) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=8').run();
  seedProject(s.db, m.machine_id, { engineersMax: 2 });
  s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at) VALUES ('p2','O','Other',?,'development',?)").run(m.machine_id, T0);
  s.db.prepare("INSERT INTO loops (project_id, state, max_attempts, engineers_max) VALUES ('p2','running',3,3)").run();
  const figures = async (query = '') => {
    const r = await s.call('GET', `/api/now?since=${DAY}${query}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return (r.json as NowAnswer).figures;
  };
  return { ...s, figures };
}

const wording = (code: 'idle_no_loop' | 'idle_only_checks' | 'loop_stopping') => { const w = words(code); return { tech: w.tech, plain: w.plain }; };

test('the engineers figure counts all running loops, or only the chosen project\'s', async (t) => {
  const w = await world(t);
  assert.equal((await w.figures()).engineers, 5);
  assert.equal((await w.figures('&project=p1')).engineers, 2);
  assert.equal((await w.figures('&project=p2')).engineers, 3);
});

test('a chosen project whose loop is stopped says no loop is running, whatever the others do', async (t) => {
  const w = await world(t);
  w.db.prepare("UPDATE loops SET state='stopped' WHERE project_id='p1'").run();
  w.db.prepare("INSERT INTO tasks (id, project_id, seq, title, body, stage, stage_since, priority, kind, checks, files, created_at, updated_at) VALUES ('O-1','p2',1,'Task O-1','','building',?,'medium','feature',?,'[]',?,?)").run(T0, '[{"cmd":"true","expect":"exit0"}]', T0, T0);
  const mine = await w.figures('&project=p1');
  assert.equal(mine.engineers, 0);
  assert.deepEqual(mine.idle, wording('idle_no_loop'));
  const all = await w.figures();
  assert.equal(all.atWork, 1);
  const running = words('loop_running', { engineers: all.atWork });
  assert.deepEqual(all.idle, { tech: running.tech, plain: running.plain });
});

test('a chosen project whose loop is stopping says it is stopping', async (t) => {
  const w = await world(t);
  w.db.prepare("UPDATE loops SET state='stopping' WHERE project_id='p1'").run();
  assert.deepEqual((await w.figures('&project=p1')).idle, wording('loop_stopping'));
});

/** The world, with p1's usual team: its checking loops run beside Build. One task is ready (seedProject). */
async function withTeam(t: { after: (f: () => void) => void }) {
  const w = await world(t);
  giveTeamIfNone(w.db, 'p1');
  const checks = w.db.prepare("SELECT state FROM loops WHERE project_id='p1' AND job='check'").all() as { state: string }[];
  assert.ok(checks.length > 0 && checks.every((l) => l.state === 'running'), JSON.stringify(checks));
  assert.equal((w.db.prepare("SELECT count(*) AS n FROM tasks WHERE project_id='p1' AND stage='ready'").get() as { n: number }).n, 1);
  const move = (stage: string) => w.db.prepare("UPDATE tasks SET stage=? WHERE project_id='p1'").run(stage);
  const build = (state: string) => w.db.prepare("UPDATE loops SET state=? WHERE id='p1'").run(state);
  const ask = async () => ((await w.call('GET', `/api/ask?q=waiting&since=${DAY}&project=p1`)).json as { lead: { tech: string; plain: string } }).lead;
  return { ...w, move, build, ask };
}

test('with Build stopped beside running checking loops, Now says no loop is building, not that nothing is ready', async (t) => {
  const w = await withTeam(t);
  w.build('stopped');
  const idle = wording('idle_only_checks');
  assert.deepEqual((await w.figures('&project=p1')).idle, idle);
  // Ask gives the same reason when nothing waits.
  w.move('dropped');
  assert.deepEqual(await w.ask(), { tech: `nothing waiting · ${idle.tech}`, plain: `Nothing is waiting. ${idle.plain}` });
  // Once nobody is left in the checking loops, or they are paused too, no loop is running.
  w.db.prepare("UPDATE people SET loop_id=NULL WHERE project_id='p1'").run();
  assert.deepEqual((await w.figures('&project=p1')).idle, wording('idle_no_loop'));
  w.db.prepare("UPDATE loops SET state='stopped' WHERE project_id='p1'").run();
  assert.deepEqual((await w.figures('&project=p1')).idle, wording('idle_no_loop'));
});

test('with Build stopping beside running checking loops, Now says it is stopping, with and without engineers at work', async (t) => {
  const w = await withTeam(t);
  w.build('stopping');
  assert.deepEqual((await w.figures('&project=p1')).idle, wording('loop_stopping'));
  w.move('building');
  const f = await w.figures('&project=p1');
  assert.equal(f.atWork, 1);
  assert.deepEqual(f.idle, wording('loop_stopping'));
});
