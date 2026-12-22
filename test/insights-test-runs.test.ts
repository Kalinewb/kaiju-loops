// Insights: each project's typical test run and its machine's test slots, and the finding's sentence about them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { insightsFinding } from '../shared/insights-finding.ts';
import type { TestRun, TimeFigures } from '../shared/insights.ts';
import { setup } from './helpers/server.ts';

const MIN = 60_000;

async function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const run = (sql: string, ...a: (string | number | null)[]) => s.db.prepare(sql).run(...a);
  run("INSERT INTO machines (id, name, test_slots) VALUES ('m1','Studio',2)");
  run("INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('n','N','Notch','m1',1)");
  run("INSERT INTO projects (id, key, name, created_at) VALUES ('k','C','Kaiju Planner',2)");
  [40, 43, 50].forEach((m, i) => {
    run("INSERT INTO jobs (id, kind, project_id, state, created_at) VALUES (?, 'checks', 'n', 'done', 1)", `j${i}`);
    run("INSERT INTO check_runs (id, job_id, layer, cmd, ok, cached, duration_ms) VALUES (?,?, 'own','x',1,0,?)", `c${i}`, `j${i}`, m * MIN);
  });
  return s;
}

test('GET /api/insights gives each project its median test run and its machine', async (t) => {
  const s = await world(t);
  const r = await s.call('GET', '/api/insights');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.testRuns, [
    { projectId: 'k', minutes: null, samples: 0, machineId: null, machineName: null, testSlots: null },
    { projectId: 'n', minutes: 43, samples: 3, machineId: 'm1', machineName: 'Studio', testSlots: 2 },
  ]);
});

test('?project limits testRuns to that project; no history is null minutes', async (t) => {
  const s = await world(t);
  const n = await s.call('GET', '/api/insights?project=n');
  assert.deepEqual(n.json.testRuns.map((x: TestRun) => x.projectId), ['n']);
  const k = await s.call('GET', '/api/insights?project=k');
  assert.deepEqual(k.json.testRuns.map((x: TestRun) => [x.projectId, x.minutes]), [['k', null]]);
});

test('insightsFinding appends the test run sentence, and only with minutes and a slot', () => {
  const time = { includesAsleep: false, projects: [{
    projectId: 'n', name: 'Notch', basis: 4, note: null, totalMs: 100,
    phases: [],
    groups: [{ group: 'building', ms: 6, share: 0.06 }, { group: 'tests', ms: 45, share: 0.45 }, { group: 'waiting', ms: 10, share: 0.1 }],
  }] } as unknown as TimeFigures;
  const run = (o: Partial<TestRun>): TestRun => ({ projectId: 'n', minutes: 43, samples: 3, machineId: 'm1', machineName: 'Studio', testSlots: 2, ...o });
  const plain = insightsFinding(time)!.plain;
  assert.equal(insightsFinding(time, [run({})])!.plain, `${plain} One test run takes about 43 minutes and only 2 run at a time.`);
  assert.match(insightsFinding(time, [run({ testSlots: 1 })])!.plain, /only one runs at a time\.$/);
  assert.equal(insightsFinding(time, [run({ minutes: null })])!.plain, plain);
  assert.equal(insightsFinding(time, [run({ testSlots: null })])!.plain, plain);
  assert.equal(insightsFinding(time, [run({ projectId: 'other' })])!.plain, plain);
});
