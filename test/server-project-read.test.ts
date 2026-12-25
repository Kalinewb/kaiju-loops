// Reading the project through the app (server/routes/project-read.ts): the owner presses, one computer claims and finishes
// one read job, and the screen gets what it found or why not. Nothing is started and nothing is filled in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { claimWork } from '../server/engine/claim.ts';
import { saveProviderKey } from '../server/engine/keys.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { finishWork, storeEvents } from '../server/engine/report.ts';
import { READ_MAX_SECONDS, READ_MAX_USD } from '../server/engine/read-job.ts';
import { READ_SCHEMA, buildReadPrompt } from '../server/engine/roles/setup.ts';
import { PROJECT_READ_REFUSAL_CODES } from '../server/routes/project-read.ts';
import type { StreamMessage } from '../shared/api.ts';
import type { ClaimedJob, JobResult, ReadPayload } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import type { WordParams } from '../shared/words.ts';
import { all, joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

const ADDRESS = 'https://example.com/me/recipes.git';
const FOUND = {
  tools: 'TypeScript with Node.', how_to_test: 'With the test script.', release: 'By hand.', activity: 'Worked on this week.',
  checks: [{ cmd: 'npm test', expect: 'exit0' }], stage: 'development', sensitive_areas: ['server/auth.ts'],
};
const GOOD: JobResult = { outcome: 'ok', answer: FOUND };
/** Something a model or a machine wrote: it may show in a technical text, never in a plain one. */
const THEIRS = 'zebra-text /srv/secret';

/** A logged-in owner, a ready machine with a working AI provider, and a draft project with an address, made through the app. */
async function world(t: test.TestContext, project: Record<string, unknown> = { repo_url: ADDRESS }) {
  const s = setup(); t.after(s.close);
  await s.login();
  const ctx = s.app.engine;
  const machineId = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machineId);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machineId);
  const added = await s.call('POST', '/api/projects', project);
  assert.equal(added.status, 201, JSON.stringify(added.json));
  const id = added.json.id as string;
  const addChange = added.headers.get('x-change-id')!;
  const path = `/api/projects/${id}/read`;
  const ask = () => s.call('POST', path);
  const view = async () => (await s.call('GET', path)).json;
  const jobs = () => all<{ id: string; state: string; machine_id: string }>(s.db, 'SELECT id, state, machine_id FROM jobs ORDER BY rowid');
  const claim = (machine = machineId) => claimWork(ctx, machine, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, machineId, job.id, { result });
  /** A press that is taken, then its job claimed. */
  const taken = async () => {
    const r = await ask();
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.state, 'waiting');
    return claim()!;
  };
  /** The machine reports what a run cost. */
  const spend = (job: ClaimedJob, cost: number) => storeEvents(ctx, machineId, job.id, [{
    id: randomUUID(), kind: 'model_run',
    data: { role: 'pm', provider_kind: 'claude-code', model_id: 'm-small', effort: 'low', started_at: 1, ended_at: 2, cost_usd: cost, cost_estimated: false, tokens_in: 1, tokens_out: 1, tokens_cache: null, state: 'ok' },
  }]);
  /** Another ready machine, with the provider working on it. */
  const second = (provider = true) => {
    const other = joinMachine(s.db, 'Server').machine_id;
    s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3 WHERE id=?").run(other);
    if (provider) s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(other);
    return other;
  };
  return { s, ctx, machineId, id, addChange, path, ask, view, jobs, claim, finish, taken, spend, second };
}
type World = Awaited<ReturnType<typeof world>>;

/** The answer refuses with this code and its two wordings. */
function assertRefused(r: Reply, status: number, code: string, params: WordParams = {}) {
  const w = words(code, params);
  assert.equal(r.status, status, `${code}: ${JSON.stringify(r.json)}`);
  assert.equal(r.json.code, code);
  assert.equal(r.json.tech, w.tech, code);
  assert.equal(r.json.error, w.plain, code);
  assert.notEqual(r.json.tech, r.json.error, code);
}

/** A press that is refused makes and removes no job. */
async function refused(w: World, status: number, code: string) {
  const before = JSON.stringify(w.jobs());
  assertRefused(await w.ask(), status, code);
  assert.equal(JSON.stringify(w.jobs()), before, code);
}

/** Everything the owner set up, which a reading must not touch. */
const settings = (w: World) => JSON.stringify(['projects', 'loops', 'goals', 'tasks', 'people', 'sensitive_areas', 'assign_rules', 'changes']
  .map((table) => all(w.s.db, `SELECT * FROM ${table} ORDER BY rowid`)));

test('a press queues one job, a machine claims it with no loop running, and a good answer is shown with its cost', async (t) => {
  const w = await world(t);
  assert.deepEqual(await w.view(), { state: 'none', found: null, failure: null, cost_usd: 0 });
  const before = settings(w);

  const asked = await w.ask();
  assert.equal(asked.status, 200, JSON.stringify(asked.json));
  assert.deepEqual(asked.json, { state: 'waiting', found: null, failure: null, cost_usd: 0, wait: words('read_wait_pickup') });
  assert.equal(w.jobs().length, 1);
  assert.equal(one<{ state: string }>(w.s.db, 'SELECT state FROM loops WHERE project_id=?', w.id).state, 'setting_up');

  const job = w.claim()!;
  const payload = job.payload as unknown as ReadPayload;
  const { key, name } = one<{ key: string; name: string }>(w.s.db, 'SELECT key, name FROM projects WHERE id=?', w.id);
  assert.deepEqual(payload, {
    kind: 'role', role_name: 'read', person_id: null, provider_id: 'cli1',
    project: { id: w.id, key, name, repo_url: ADDRESS, main_branch: 'main' },
    prompt: buildReadPrompt({ name }), schema: READ_SCHEMA,
    role: { provider_kind: 'claude-code', model: null, tier: 'small', effort: 'low' },
    max_seconds: READ_MAX_SECONDS, max_usd: READ_MAX_USD,
  });
  assert.deepEqual([READ_MAX_SECONDS, READ_MAX_USD], [300, 0.5]);
  assert.deepEqual(await w.view(), { state: 'reading', found: null, failure: null, cost_usd: 0 });

  w.spend(job, 0.03);
  w.finish(job, GOOD);
  assert.deepEqual(await w.view(), { state: 'done', found: FOUND, failure: null, cost_usd: 0.03 });
  assert.equal(w.jobs().length, 1);
  assert.equal(w.claim(), null, 'nothing else was started');
  assert.equal(settings(w), before, 'nothing was filled in');

  // Reading it again adds to what it cost.
  const again = await w.taken();
  w.spend(again, 0.02);
  w.finish(again, GOOD);
  assert.equal((await w.view()).cost_usd, 0.05);
});

test('the run is kept under the provider the payload names, and an address provider is handed its key', async (t) => {
  const runs = (w: World) => all<{ provider_id: string | null }>(w.s.db, 'SELECT provider_id FROM model_runs ORDER BY rowid').map((r) => r.provider_id);

  // The older provider of the kind does not work on this machine, so the payload names the newer one.
  const w = await world(t);
  w.s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli2','claude-code','Other plan',1)").run();
  w.s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli2',1)").run(w.machineId);
  w.s.db.prepare("UPDATE machine_providers SET ok=0 WHERE provider_id='cli1'").run();
  const job = await w.taken();
  assert.equal((job.payload as unknown as ReadPayload).provider_id, 'cli2');
  w.spend(job, 0.01);
  assert.deepEqual(runs(w), ['cli2']);
  // Once that provider is removed, the run is kept under none, never under another of the kind.
  w.s.db.prepare('UPDATE model_runs SET provider_id=NULL').run();
  w.s.db.prepare("DELETE FROM machine_providers WHERE provider_id='cli2'").run();
  w.s.db.prepare("DELETE FROM providers WHERE id='cli2'").run();
  w.spend(job, 0.01);
  assert.deepEqual(runs(w), [null, null]);

  const api = await world(t);
  api.s.db.prepare("DELETE FROM machine_providers").run();
  api.s.db.prepare("DELETE FROM providers").run();
  api.s.db.prepare("INSERT INTO providers (id, kind, name, base_url, models, created_at) VALUES ('api','openai-compat','api','http://127.0.0.1:1111/api',?,0)")
    .run(JSON.stringify([{ id: 'm-small', tier: 'small' }]));
  saveProviderKey(api.s.dir, 'api', 'not-a-real-key');
  const handed = await api.taken();
  assert.deepEqual(handed.connection, { base_url: 'http://127.0.0.1:1111/api', api_key: 'not-a-real-key' });
});

test('every refusal has its status, code and both wordings, and makes no job', async (t) => {
  const seen = new Set<string>();
  const check = async (w: World, status: number, code: string) => { await refused(w, status, code); seen.add(code); };

  const w = await world(t);
  assertRefused(await w.s.call('GET', '/api/projects/no-such/read'), 404, 'refusal_project_gone');
  assertRefused(await w.s.call('POST', '/api/projects/no-such/read'), 404, 'refusal_project_gone');
  assert.equal(w.jobs().length, 0);

  w.s.db.prepare('UPDATE machine_providers SET ok=0').run();
  await check(w, 409, 'read_no_provider');
  w.s.db.prepare("UPDATE machines SET state='offline'").run();
  await check(w, 409, 'read_no_machine');
  w.s.db.prepare("UPDATE machines SET state='ready'").run();
  w.s.db.prepare('UPDATE machine_providers SET ok=1').run();

  await w.taken();
  await check(w, 409, 'read_running');
  w.s.db.prepare("UPDATE projects SET setup_state='ready' WHERE id=?").run(w.id);
  await check(w, 409, 'read_project_ready');

  const bare = await world(t, {});
  await check(bare, 400, 'read_needs_repo');

  assert.deepEqual([...seen].sort(), [...PROJECT_READ_REFUSAL_CODES].sort());
});

test('a project that names a machine is only read there, also while that one is away', async (t) => {
  const w = await world(t);
  const own = w.second(false);
  assert.equal((await w.s.call('PATCH', `/api/projects/${w.id}`, { machine_id: own })).status, 200);
  await refused(w, 409, 'read_no_provider');
  w.s.db.prepare("UPDATE machines SET state='offline' WHERE id=?").run(own);
  await refused(w, 409, 'read_no_machine');
  assert.equal(w.jobs().length, 0);

  w.s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(own);
  w.s.db.prepare("UPDATE machines SET state='ready' WHERE id=?").run(own);
  assert.equal((await w.ask()).status, 200);
  assert.deepEqual(w.jobs().map((j) => j.machine_id), [own]);
  assert.equal(w.claim(), null, 'the other machine does not get it');
  w.s.db.prepare("UPDATE machines SET state='asleep' WHERE id=?").run(own);
  assert.equal(w.claim(), null, 'nor while its own is away');
  await refused(w, 409, 'read_no_machine');
  assert.deepEqual(w.jobs().map((j) => [j.state, j.machine_id]), [['queued', own]]);
});

test('without a machine of its own it goes to the first ready one that has a provider', async (t) => {
  const w = await world(t);
  const other = w.second();
  w.s.db.prepare('UPDATE machine_providers SET ok=0 WHERE machine_id=?').run(w.machineId);
  assert.equal((await w.ask()).status, 200);
  assert.deepEqual(w.jobs().map((j) => j.machine_id), [other]);
});

test('a sample machine never gets a read', async (t) => {
  const w = await world(t);
  w.s.db.prepare("INSERT INTO machines (id, name, state, engineer_slots) VALUES ('sample-laptop','Sample laptop','ready',3)").run();
  w.s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES ('sample-laptop','cli1',1)").run();
  w.s.db.prepare("UPDATE machines SET state='offline' WHERE id=?").run(w.machineId);
  await refused(w, 409, 'read_no_machine');
  w.s.db.prepare("UPDATE projects SET machine_id='sample-laptop' WHERE id=?").run(w.id);
  await refused(w, 409, 'read_no_machine');
  assert.equal(w.jobs().length, 0);
});

test('each way of failing has its own code, and nothing a model or machine wrote is in the plain wording', async (t) => {
  const limitAt = Date.now() + 3_600_000;
  const report = (result: JobResult) => async (w: World) => { w.finish(await w.taken(), result); };
  const cases: [string, (w: World) => Promise<unknown>][] = [
    ['read_no_code', async (w) => finishWork(w.ctx, w.machineId, (await w.taken()).id, { error: THEIRS })],
    ['read_failed', report({ outcome: 'error', detail: THEIRS })],
    ['read_machine', report({ outcome: 'env_failed', detail: THEIRS })],
    ['read_limit', report({ outcome: 'limit', limit: { window: 'five_hour', resets_at: limitAt, tech: THEIRS } })],
    ['read_lost', async (w) => { await w.taken(); expireLeases(w.ctx, w.ctx.now() + w.ctx.leaseMs + 1); }],
    ['read_unreadable', report({ outcome: 'ok', answer: { ...FOUND, extra: THEIRS } })],
    ['read_text', report({ outcome: 'ok', answer: { ...FOUND, tools: `${THEIRS}\nsecond line` } })],
    ['read_checks', report({ outcome: 'ok', answer: { ...FOUND, checks: [{ cmd: THEIRS, expect: 'maybe' }] } })],
    ['read_stage', report({ outcome: 'ok', answer: { ...FOUND, stage: THEIRS } })],
    ['read_areas', report({ outcome: 'ok', answer: { ...FOUND, sensitive_areas: [`../${THEIRS}`] } })],
  ];
  for (const [code, make] of cases) {
    const w = await world(t);
    await make(w);
    const seen = await w.view();
    assert.equal(seen.state, 'failed', code);
    assert.equal(seen.found, null, code);
    assert.equal(seen.failure.code, code);
    assert.ok(seen.failure.tech && seen.failure.plain && seen.failure.tech !== seen.failure.plain, code);
    assert.ok(!/zebra|secret|five_hour/.test(seen.failure.plain), `${code}: ${seen.failure.plain}`);
    if (['read_no_code', 'read_failed', 'read_machine'].includes(code)) assert.match(seen.failure.tech, /zebra-text/, code);
    if (code === 'read_limit') {
      const at = new Date(limitAt);
      assert.ok(seen.failure.plain.includes(`${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`), seen.failure.plain);
    }
    // After a failure, asking again makes a new job beside the old one. A lost lease left the machine asleep: it wakes.
    w.s.db.prepare("UPDATE machines SET state='ready' WHERE id=?").run(w.machineId);
    const again = await w.ask();
    assert.equal(again.status, 200, `${code}: ${JSON.stringify(again.json)}`);
    assert.equal(again.json.state, 'waiting', code);
    assert.equal(w.jobs().length, 2, code);
  }
});

test('a queued reading says why it waits', async (t) => {
  const w = await world(t);
  await w.ask();
  assert.deepEqual((await w.view()).wait, words('read_wait_pickup'));

  w.s.db.prepare('UPDATE machines SET engineer_slots=1').run();
  w.s.db.prepare("INSERT INTO jobs (id, kind, project_id, machine_id, payload, state, created_at) VALUES ('other','role',?,?,'{}','leased',1)").run(w.id, w.machineId);
  assert.deepEqual((await w.view()).wait, words('read_wait_slots', { machineName: 'Laptop' }));

  const seen = Date.now() - 60_000;
  w.s.db.prepare("UPDATE machines SET state='asleep', last_seen_at=?").run(seen);
  const at = new Date(seen);
  const since = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  assert.deepEqual((await w.view()).wait, words('read_wait_machine', { machineName: 'Laptop', since }));
});

test('asking again while it waits leaves one job, made anew', async (t) => {
  const w = await world(t);
  await w.ask();
  const [first] = w.jobs();
  // Its machine has gone away: the new one goes to a machine that is there.
  const other = w.second();
  w.s.db.prepare("UPDATE machines SET state='asleep' WHERE id=?").run(w.machineId);
  const again = await w.ask();
  assert.equal(again.status, 200, JSON.stringify(again.json));
  assert.equal(w.jobs().length, 1);
  assert.notEqual(w.jobs()[0].id, first.id);
  assert.equal(w.jobs()[0].machine_id, other);
});

test('a reading of another address than the project has now counts as none', async (t) => {
  const w = await world(t);
  const job = await w.taken();
  w.spend(job, 0.02);
  w.finish(job, GOOD);
  assert.equal((await w.s.call('PATCH', `/api/projects/${w.id}`, { repo_url: 'https://example.com/me/other.git' })).status, 200);
  assert.deepEqual(await w.view(), { state: 'none', found: null, failure: null, cost_usd: 0.02 });
});

test('a queued reading is not handed out once the setup is finished', async (t) => {
  const w = await world(t, { repo_url: ADDRESS, name: 'Recipe box' });
  await w.ask();
  const done = await w.s.call('POST', `/api/projects/${w.id}/finish`);
  assert.equal(done.status, 200, JSON.stringify(done.json));
  assert.equal(w.claim(), null);
  assert.deepEqual(w.jobs().map((j) => j.state), ['queued']);
  // Undo of the finish makes it handed out again.
  assert.equal((await w.s.call('POST', `/api/undo/${done.headers.get('x-change-id')}`)).status, 200);
  assert.equal((w.claim()!.payload as unknown as ReadPayload).role_name, 'read');
});

test('Undo of the draft takes its readings and keeps the cost, and is refused while one runs', async (t) => {
  const count = (w: World, table: string) => one<{ n: number }>(w.s.db, `SELECT count(*) AS n FROM ${table}`).n;
  const w = await world(t);
  const job = await w.taken();
  w.spend(job, 0.02);
  const state = () => JSON.stringify([w.jobs(), all(w.s.db, 'SELECT * FROM model_runs'), count(w, 'projects'), count(w, 'changes')]);
  const before = state();
  assertRefused(await w.s.call('POST', `/api/undo/${w.addChange}`), 409, 'project_has_work', { kept: 'setup' });
  assert.equal(state(), before);

  w.finish(job, GOOD);
  await w.ask(); // and one that still waits
  const undone = await w.s.call('POST', `/api/undo/${w.addChange}`);
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  for (const table of ['projects', 'loops', 'jobs']) assert.equal(count(w, table), 0, table);
  assert.deepEqual(all(w.s.db, 'SELECT job_id, project_id, provider_id, cost_usd FROM model_runs').map((r) => ({ ...r })),
    [{ job_id: null, project_id: null, provider_id: 'cli1', cost_usd: 0.02 }]);
});

test('the end and the loss of a reading each tell the screens', async (t) => {
  const topics: string[] = [];
  const watched = (w: World) => ({ ...w.ctx, publish: (m: StreamMessage) => { topics.push(m.topic); w.ctx.publish(m); } });
  const loops = () => topics.splice(0).filter((x) => x === 'loops').length;

  for (const req of [{ result: GOOD }, { error: 'it broke' }]) {
    const w = await world(t);
    const job = await w.taken();
    finishWork(watched(w), w.machineId, job.id, req);
    assert.equal(loops(), 1);
  }

  const w = await world(t);
  await w.taken();
  assert.equal(expireLeases(watched(w), w.ctx.now() + w.ctx.leaseMs + 1).length, 1);
  assert.equal(loops(), 1);
});
