// The one line on an idle Now screen looks at real work before a sample task that stands still. When only such tasks are
// ready it names the sample project, and Ask speaks of 'these tasks' when a group of them has more than one.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { addSampleProjects } from '../server/engine/sample-projects.ts';
import type { AskAnswer } from '../shared/ask.ts';
import type { NowAnswer } from '../shared/now.ts';
import { words } from '../shared/words.ts';
import { joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const NOW = new Date(2031, 4, 14, 12, 0).getTime();
const SHOP = 'sample-northwind-shop';
const LEDGER = 'sample-ledger-api';
const ONE = 'No team works on this sample project, so this task stays where it is.';
const MANY = 'No team works on this sample project, so these tasks stay where they are.';
const TECH = 'waiting · sample project on a sample machine that takes no work';

/** The sample projects with no tasks of their own, both running, and a way to put a ready task first in the queue. */
async function world(t: TestContext) {
  const s = setup({ app: { now: () => NOW } });
  t.after(s.close);
  await s.login();
  addSampleProjects(s.db, NOW);
  s.db.prepare("UPDATE loops SET state='running', state_reason_code=NULL, state_reason_tech=NULL, state_reason_plain=NULL WHERE project_id=?").run(LEDGER);
  const get = async <T>(url: string): Promise<T> => {
    const r = await s.call('GET', url);
    assert.equal(r.status, 200, `${url}: ${JSON.stringify(r.json)}`);
    return r.json as T;
  };
  let seq = 90;
  const still = (id: string, project = SHOP) => s.db.prepare(`INSERT INTO tasks (id, project_id, seq, title, body, stage, stage_since, priority, kind, checks, files, created_at, updated_at)
      VALUES (?,?,?,?,'','ready',?,'critical','feature',?,'[]',?,?)`)
    .run(id, project, ++seq, `Sample task ${id}`, NOW, JSON.stringify([{ cmd: 'true', expect: 'exit0' }]), NOW, NOW);
  const real = () => {
    const { machine_id } = joinMachine(s.db, 'Laptop', NOW);
    seedProject(s.db, machine_id);
    return machine_id;
  };
  const now = () => get<NowAnswer>('/api/now?since=0');
  const idle = async () => (await now()).figures.idle;
  const groups = async () => (await get<AskAnswer>('/api/ask?q=waiting&since=0')).groups;
  const detail = async (id: string) => (await get<{ status: { tech: string; plain: string } }>(`/api/tasks/${id}`)).status;
  return { s, still, real, now, idle, groups, detail };
}

test('a real ready task behind a still sample task is what the idle line speaks of', async (t) => {
  const w = await world(t);
  w.still('NS-91');
  w.real();
  assert.deepEqual((await w.now()).cards.filter((c) => c.stage === 'ready').map((c) => c.id), ['NS-91', 'N-1']);
  const idle = await w.idle();
  assert.match(idle.plain, /^Waiting for its turn/);
  assert.doesNotMatch(`${idle.tech} ${idle.plain}`, /sample/i);
});

test('the same when the computer of the real task is asleep', async (t) => {
  const w = await world(t);
  w.still('NS-91');
  const machine = w.real();
  w.s.db.prepare("UPDATE machines SET state='asleep' WHERE id=?").run(machine);
  const idle = await w.idle();
  assert.match(idle.plain, /^Waits for the computer "Laptop"/);
  assert.doesNotMatch(`${idle.tech} ${idle.plain}`, /sample/i);
});

test('with only still sample tasks ready, the line names the sample project in both wordings', async (t) => {
  const w = await world(t);
  w.still('NS-91');
  assert.deepEqual(await w.idle(), {
    tech: 'waiting · sample project "Northwind Shop" on a sample machine that takes no work',
    plain: 'No team works on the sample project "Northwind Shop", so this task stays where it is.',
  });
  w.still('NS-92');
  assert.equal((await w.idle()).plain, 'No team works on the sample project "Northwind Shop", so these tasks stay where they are.');
  // The line speaks of the first task in the order, and counts only the tasks of that task's project.
  w.still('LA-91', LEDGER);
  assert.equal((await w.idle()).plain, 'No team works on the sample project "Ledger API", so this task stays where it is.');
});

test('Ask says "this task" for one and "these tasks" for two, and two sample projects stay two groups', async (t) => {
  const w = await world(t);
  w.still('NS-91');
  w.still('LA-91', LEDGER);
  assert.deepEqual((await w.groups()).map((g) => g.text), [{ tech: TECH, plain: ONE }, { tech: TECH, plain: ONE }]);
  w.still('NS-92');
  const groups = await w.groups();
  assert.deepEqual(groups.map((g) => [g.projectName, g.count, g.text.plain]), [['Northwind Shop', 2, MANY], ['Ledger API', 1, ONE]]);
  assert.deepEqual(groups[0].text, { tech: TECH, plain: MANY });
});

test('the card and the detail of a still task keep their text', async (t) => {
  const w = await world(t);
  w.still('NS-91');
  w.still('NS-92');
  const lasted = words('status_lasted', { minutes: 0 });
  const status = { tech: `${TECH} · ${lasted.tech}`, plain: `${ONE} ${lasted.plain}` };
  for (const id of ['NS-91', 'NS-92']) {
    assert.deepEqual((await w.now()).cards.find((c) => c.id === id)!.status, status, id);
    assert.deepEqual(await w.detail(id), status, id);
  }
});
