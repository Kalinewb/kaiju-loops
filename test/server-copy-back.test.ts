import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { safetyCopy } from '../server/backup.ts';
import { record } from '../server/changes.ts';
import { putCopyBack } from '../server/copy-back.ts';
import { migrate } from '../server/db.ts';
import { applyEvent, inTransaction } from '../server/engine/apply.ts';
import { claimWork } from '../server/engine/claim.ts';
import { engineContext } from '../server/engine/context.ts';
import type { EngineContext } from '../server/engine/context.ts';
import { addLiveSample } from '../server/engine/sample-live.ts';
import { createJoinCode, registerMachine, spendJoinCode } from '../server/engine/machines.ts';
import { fillSampleData, removeSampleData } from '../server/engine/sample.ts';
import { HttpError } from '../server/http/errors.ts';
import { LATEST_VERSION } from '../server/migrations/index.ts';
import type { StreamMessage } from '../shared/api.ts';
import type { FlowEvent } from '../shared/flow.ts';
import { words } from '../shared/words.ts';
import { addTask, joinMachine, one, all, seedProject } from './helpers/engine.ts';
import { PASSWORD, setup } from './helpers/server.ts';

const TOPICS = ['events', 'loops', 'machines', 'plan', 'prefs', 'providers', 'questions', 'tasks'];
const KEPT_NOW = ['users', 'sessions', 'prefs', 'api_tokens', 'limit_samples', 'machines', 'providers', 'machine_providers', 'settings'];

function start() {
  const s = setup();
  const published: StreamMessage[] = [];
  const ctx: EngineContext = engineContext({ db: s.db, dataDir: s.dir, publish: (m) => { published.push(m); } });
  return { ...s, ctx, published };
}
type World = ReturnType<typeof start>;

/** Every row of every table, in the order the engine would meet them. */
function snapshot(db: DatabaseSync, skip: string[] = []): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name").all() as { name: string }[];
  for (const { name } of tables) {
    if (skip.includes(name)) continue;
    const { wr } = db.prepare("SELECT wr FROM pragma_table_list WHERE schema='main' AND name=?").get(name) as { wr: number };
    out[name] = db.prepare(`SELECT * FROM "${name}"${wr ? '' : ' ORDER BY rowid'}`).all().map((r) => ({ ...r }));
  }
  return out;
}

/** The snapshot after a restore without the lines that say so, which the copy cannot hold; p1 has exactly one of them. */
function withoutRestoreLine(shot: Record<string, unknown[]>): Record<string, unknown[]> {
  const events = shot.events as { project_id: string; text_code: string | null }[];
  assert.equal(events.filter((e) => e.text_code === 'history_copy_back' && e.project_id === 'p1').length, 1);
  return { ...shot, events: events.filter((e) => e.text_code !== 'history_copy_back') };
}

const copyNow = (w: World) => safetyCopy(w.db, w.dir);
const keptPath = (w: World, name: string) => join(w.dir, 'manual-copies', name);
const copies = (w: World) => (existsSync(join(w.dir, 'manual-copies')) ? readdirSync(join(w.dir, 'manual-copies')) : []);
const restoringFiles = (w: World) => readdirSync(w.dir).filter((n) => n.startsWith('.restoring-'));

function sound(db: DatabaseSync) {
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1);
  assert.ok(!all<{ name: string }>(db, 'PRAGMA database_list').some((d) => d.name === 'restoring'), 'the copy is no longer attached');
}

/** Refused with this status and code, both wordings, nothing changed, nothing left behind and nobody told. */
function refused(w: World, file: string, status: number, code: string) {
  const before = snapshot(w.db);
  w.published.length = 0;
  assert.throws(() => putCopyBack(w.ctx, file), (e: unknown) => {
    assert.ok(e instanceof HttpError, String(e));
    assert.equal(e.status, status);
    assert.deepEqual(e.extra, { code, tech: words(code).tech });
    assert.equal(e.message, words(code).plain);
    assert.match(e.message, /Nothing was changed|everything is as it was/);
    return true;
  });
  assert.deepEqual(snapshot(w.db), before);
  assert.deepEqual(restoringFiles(w), []);
  assert.deepEqual(w.published, []);
  sound(w.db);
}

/** A machine, the project 'p1' with a stopped loop, a goal, a task, and a line of the undo log. */
function seed(w: World, loop: 'running' | 'stopped' = 'stopped') {
  const m = joinMachine(w.db, 'Laptop', Date.now());
  seedProject(w.db, m.machine_id);
  if (loop === 'stopped') w.db.exec("UPDATE loops SET state='stopped'");
  const goal = w.db.prepare('INSERT INTO goals (id, project_id, rank, title, created_at) VALUES (?,?,?,?,?)');
  // Ids out of order, so that the order of the rows is not the order of their keys.
  goal.run('z-goal', 'p1', 1, 'First', 1);
  goal.run('a-goal', 'p1', 2, 'Second', 2);
  const row = one(w.db, "SELECT * FROM tasks WHERE id='N-1'");
  record(w.db, { actor: 'owner', via: 'test', table: 'tasks', rowId: 'N-1', before: row, after: { ...row, title: 'Other' } });
  return m;
}

function change(w: World) {
  w.db.exec("UPDATE goals SET title='Changed' WHERE id='z-goal'");
  w.db.exec("DELETE FROM goals WHERE id='a-goal'");
  w.db.exec('DELETE FROM changes');
  addTask(w.db, 'N-2', 2);
}

test('every replaced table gets exactly the rows of the copy, in the same order', (t) => {
  const w = start(); t.after(w.close);
  seed(w);
  // A table added later comes along without anyone naming it.
  w.db.exec("CREATE TABLE later (id TEXT PRIMARY KEY, note TEXT); INSERT INTO later VALUES ('b','one'), ('a','two')");
  w.db.exec("INSERT INTO task_deps (task_id, dep_id) SELECT 'N-1', 'N-1' WHERE 0");
  addTask(w.db, 'N-0', 9);
  w.db.exec("INSERT INTO task_deps (task_id, dep_id) VALUES ('N-1','N-0')");
  const file = copyNow(w);
  const then = snapshot(w.db, KEPT_NOW);
  assert.ok(then.goals!.length === 2 && then.changes!.length === 1 && then.tasks!.length === 2);
  change(w);
  w.db.exec('DELETE FROM later; DELETE FROM task_deps');

  const done = putCopyBack(w.ctx, file);
  assert.deepEqual(withoutRestoreLine(snapshot(w.db, KEPT_NOW)), then);
  assert.equal(done.stopped, 0);
  assert.equal(done.note.code, 'copy_back_done');
  assert.equal(done.note.plain, 'The safety copy was put back.');
  assert.ok(done.note.tech.length > 0);
  assert.deepEqual(restoringFiles(w), []);
  sound(w.db);
});

test('the data of just before is kept in a copy, and putting that one back brings the changes back', (t) => {
  const w = start(); t.after(w.close);
  seed(w);
  const file = copyNow(w);
  const then = snapshot(w.db, KEPT_NOW);
  change(w);
  const changed = snapshot(w.db, KEPT_NOW);

  const { kept } = putCopyBack(w.ctx, file);
  assert.ok(copies(w).includes(kept));
  assert.deepEqual(withoutRestoreLine(snapshot(w.db, KEPT_NOW)), then);
  putCopyBack(w.ctx, keptPath(w, kept));
  assert.deepEqual(withoutRestoreLine(snapshot(w.db, KEPT_NOW)), changed);
  sound(w.db);
});

test('when the copy of the present data cannot be made, its own refusal goes out and nothing changes', (t) => {
  const w = start(); t.after(w.close);
  seed(w);
  const file = join(w.dir, 'elsewhere.db');
  copyFileSync(copyNow(w), file);
  rmSync(join(w.dir, 'manual-copies'), { recursive: true });
  writeFileSync(join(w.dir, 'manual-copies'), 'not a folder');
  change(w);
  const before = snapshot(w.db);
  assert.throws(() => putCopyBack(w.ctx, file), (e: unknown) => e instanceof HttpError && (e.extra as { code: string }).code === 'copy_back_not_kept');
  assert.deepEqual(snapshot(w.db), before);
  assert.deepEqual(restoringFiles(w), []);
});

test('the password, the login and the access tokens stay as they are now', async (t) => {
  const w = start(); t.after(w.close);
  await w.login();
  const old = await w.makeToken('full', 'old one');
  const file = copyNow(w);

  const NEW = 'another long password';
  w.auth.setPassword(NEW);
  assert.equal((await w.call('POST', '/api/auth/login', { password: NEW })).status, 200);
  const { id } = one<{ id: string }>(w.db, "SELECT id FROM api_tokens WHERE name='old one'");
  assert.equal((await w.call('DELETE', `/api/tokens/${id}`)).status, 200);
  const fresh = await w.makeToken('read', 'new one');

  putCopyBack(w.ctx, file);

  assert.equal((await w.call('GET', '/api/me')).status, 200, 'the present login is still logged in');
  assert.equal((await w.withToken(old, 'GET', '/api/me')).status, 401, 'a removed token never comes back');
  assert.equal((await w.withToken(fresh, 'GET', '/api/me')).status, 200);
  assert.equal((await w.call('POST', '/api/auth/login', { password: PASSWORD })).status, 401);
  assert.equal((await w.call('POST', '/api/auth/login', { password: NEW })).status, 200);
});

test('machines and providers of now stay, those of the copy come back, and a used join code stays used', async (t) => {
  const w = start(); t.after(w.close);
  const now = Date.now();
  const gone = joinMachine(w.db, 'Only in the copy', now);
  const provider = w.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES (?, 'claude-code', ?, ?)");
  provider.run('pv-old', 'Old', now);
  w.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?, 'pv-old', 1)").run(gone.machine_id);
  // Not 'offline' in the copy, so that only the restore can make it so.
  w.db.prepare("UPDATE machines SET state='ready' WHERE id=?").run(gone.machine_id);
  const { code: spent } = createJoinCode(w.db, now);
  const file = copyNow(w);

  w.db.prepare('DELETE FROM machines WHERE id=?').run(gone.machine_id);
  w.db.exec("DELETE FROM providers WHERE id='pv-old'");
  assert.ok(spendJoinCode(w.db, spent, now));
  const later = joinMachine(w.db, 'Joined later', now);
  provider.run('pv-new', 'New', now);
  w.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?, 'pv-new', 1)").run(later.machine_id);
  // A machine of now keeps its state, so not the one it got when it joined.
  w.db.prepare("UPDATE machines SET state='running' WHERE id=?").run(later.machine_id);
  const laterRow = one(w.db, 'SELECT * FROM machines WHERE id=?', later.machine_id);

  putCopyBack(w.ctx, file);

  assert.deepEqual(one(w.db, 'SELECT * FROM machines WHERE id=?', later.machine_id), laterRow);
  assert.equal((await w.withToken(later.token, 'POST', '/api/runner/heartbeat', { running: [] })).status, 200);
  assert.equal(one<{ state: string }>(w.db, 'SELECT state FROM machines WHERE id=?', gone.machine_id).state, 'offline');
  assert.equal((await w.withToken(gone.token, 'POST', '/api/runner/heartbeat', { running: [] })).status, 401, 'its key was removed and stays removed');
  assert.deepEqual(all<{ id: string }>(w.db, 'SELECT id FROM providers ORDER BY id').map((p) => p.id), ['pv-new', 'pv-old']);
  assert.deepEqual(all<{ provider_id: string }>(w.db, 'SELECT provider_id FROM machine_providers ORDER BY provider_id').map((p) => p.provider_id), ['pv-new', 'pv-old']);
  assert.equal(spendJoinCode(w.db, spent, now), false);
  sound(w.db);
});

/** Reports on a task whose build was claimed, and leaves its next job as the engine queued it. */
function advance(w: World, taskId: string, events: FlowEvent[]) {
  const attempt = one<{ id: string }>(w.db, 'SELECT id FROM attempts WHERE task_id=? AND ended_at IS NULL', taskId);
  for (const e of events) {
    w.db.prepare("UPDATE jobs SET state='done', lease_until=NULL WHERE task_id=? AND state IN ('queued','leased')").run(taskId);
    assert.ok(inTransaction(w.ctx, (ob) => applyEvent(w.ctx, ob, taskId, e, attempt.id)), `${e.type} fits ${taskId}`);
  }
}
const BUILT: FlowEvent = { type: 'build_done', result: { outcome: 'ok', head_sha: 'a'.repeat(40), base_sha: 'b'.repeat(40), files_changed: ['built.txt'] } };
const TESTED: FlowEvent = { type: 'checks_done', result: { outcome: 'passed' } };
const REVIEWED: FlowEvent = { type: 'review_done', result: { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: 'fine' } } };

test('the copy\'s loops are stopped and its waiting and running jobs never run', (t) => {
  const w = start(); t.after(w.close);
  const m = joinMachine(w.db, 'Laptop', Date.now());
  seedProject(w.db, m.machine_id, { engineersMax: 4, files: ['a/**'] });
  w.db.exec('UPDATE machines SET engineer_slots=4');
  w.db.exec('UPDATE loops SET goal=\'full\'');
  const project: Record<string, FlowEvent[]> = {
    'N-1': [BUILT, TESTED, REVIEWED], // a merge waits
    'N-2': [BUILT, TESTED], // a review waits
    'N-3': [BUILT], // a test run waits
    'N-4': [], // being built
  };
  const ids = Object.keys(project);
  for (const [i, id] of ids.entries()) if (i) addTask(w.db, id, i + 1, { files: [`${id}/**`] });
  for (const _ of ids) assert.equal(claimWork(w.ctx, m.machine_id, { free_engineer_slots: 4, free_test_slots: 0 })?.payload.kind, 'build');
  for (const [id, events] of Object.entries(project)) advance(w, id, events);
  const stages = () => Object.fromEntries(all<{ id: string; stage: string }>(w.db, 'SELECT id, stage FROM tasks ORDER BY id').map((r) => [r.id, r.stage]));
  assert.deepEqual(stages(), { 'N-1': 'merging', 'N-2': 'review', 'N-3': 'tests', 'N-4': 'building' });
  assert.deepEqual(all<{ kind: string; state: string }>(w.db, "SELECT kind, state FROM jobs WHERE state IN ('queued','leased') ORDER BY task_id").map((j) => `${j.kind} ${j.state}`),
    ['merge queued', 'review queued', 'checks queued', 'build leased']);
  const file = copyNow(w);
  w.db.exec("UPDATE jobs SET state='lost'"); // since then nothing is on a computer
  const machineState = one(w.db, 'SELECT state FROM machines');
  w.published.length = 0;

  const done = putCopyBack(w.ctx, file);

  assert.equal(done.stopped, 1);
  assert.equal(done.note.plain, 'The safety copy was put back. Its loops are stopped: look at your tasks, then press Start on Loops.');
  const why = words('loop_stopped_copy');
  assert.deepEqual({ ...one<object>(w.db, 'SELECT state, state_reason_code, state_reason_tech, state_reason_plain, state_reason_plain_by FROM loops') },
    { state: 'stopped', state_reason_code: 'loop_stopped_copy', state_reason_tech: why.tech, state_reason_plain: why.plain, state_reason_plain_by: 'template' });
  assert.deepEqual(all(w.db, "SELECT kind FROM jobs WHERE state IN ('queued','leased')"), []);
  assert.deepEqual(all<{ state: string }>(w.db, 'SELECT DISTINCT state FROM jobs ORDER BY state').map((j) => j.state), ['done', 'lost']);
  assert.deepEqual(stages(), { 'N-1': 'ready', 'N-2': 'ready', 'N-3': 'ready', 'N-4': 'ready' });
  assert.deepEqual(all(w.db, "SELECT outcome, counted FROM attempts").map((a) => ({ ...a })), Array(4).fill({ outcome: 'lost', counted: 0 }));
  const waits = all<{ phase: string; cause_tech: string; cause_plain: string }>(w.db, 'SELECT phase, cause_tech, cause_plain FROM phases WHERE ended_at IS NULL');
  assert.equal(waits.length, 4);
  for (const p of waits) {
    assert.equal(p.phase, 'waiting_start');
    assert.ok(p.cause_tech && p.cause_plain);
  }
  assert.deepEqual(one(w.db, 'SELECT state FROM machines'), machineState, 'the computer did not stop answering');
  assert.equal(claimWork(w.ctx, m.machine_id, { free_engineer_slots: 4, free_test_slots: 4 }), null);
  sound(w.db);
});

/** A copy made by an earlier VibMngr: the data at `version`, with a project whose loop runs. */
function earlier(path: string, version: number) {
  const db = new DatabaseSync(path);
  migrate(db, version);
  db.exec(`INSERT INTO projects (id, key, name, created_at) VALUES ('p1','N','Notch',1);
    INSERT INTO loops (project_id, state) VALUES ('p1','running');
    INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, created_at, updated_at) VALUES ('N-1','p1',1,'Old task','triage',1,1,1)`);
  db.close();
}

test('a copy of an earlier schema is brought up to date and put back, and the copy file is not touched', (t) => {
  for (const version of [1, 9, LATEST_VERSION - 1]) {
    const w = start(); t.after(w.close);
    const file = join(w.dir, `old-${version}.db`);
    earlier(file, version);
    const bytes = readFileSync(file);

    const done = putCopyBack(w.ctx, file);

    assert.equal(done.stopped, 1, `version ${version}`);
    assert.deepEqual({ ...one<object>(w.db, 'SELECT id, project_id, state FROM loops') }, { id: 'p1', project_id: 'p1', state: 'stopped' });
    assert.equal(one<{ title: string }>(w.db, 'SELECT title FROM tasks').title, 'Old task');
    assert.equal((w.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, LATEST_VERSION);
    assert.ok(readFileSync(file).equals(bytes));
    assert.deepEqual(restoringFiles(w), []);
    sound(w.db);
  }
});

test('a copy that cannot be used is refused and every table stays', (t) => {
  const w = start(); t.after(w.close);
  seed(w);
  const good = join(w.dir, 'good.db');
  copyFileSync(copyNow(w), good);
  change(w);
  const made = copies(w).length;
  const file = (name: string) => join(w.dir, name);

  writeFileSync(file('garbage.db'), 'this is not a database at all, only some text '.repeat(200));
  refused(w, file('garbage.db'), 409, 'copy_back_damaged');
  writeFileSync(file('empty.db'), '');
  refused(w, file('empty.db'), 409, 'copy_back_damaged');
  copyFileSync(good, file('cut.db'));
  truncateSync(file('cut.db'), 8192);
  refused(w, file('cut.db'), 409, 'copy_back_damaged');
  copyFileSync(good, file('newer.db'));
  const newer = new DatabaseSync(file('newer.db'));
  newer.exec(`PRAGMA user_version = ${LATEST_VERSION + 1}`);
  newer.close();
  refused(w, file('newer.db'), 409, 'copy_back_newer');
  refused(w, file('not-there.db'), 404, 'copy_back_gone');
  assert.equal(copies(w).length, made, 'no copy of the present data is made for a file that cannot be used');

  // A failure in the middle: the rows are already replaced when the broken one is found.
  copyFileSync(good, file('broken.db'));
  const broken = new DatabaseSync(file('broken.db'), { enableForeignKeyConstraints: false });
  broken.exec("UPDATE goals SET project_id='nobody' WHERE id='a-goal'");
  broken.close();
  const quiet = t.mock.method(console, 'error', () => {});
  refused(w, file('broken.db'), 500, 'copy_back_failed');
  assert.ok(quiet.mock.callCount() > 0, 'the cause is in the log');
});

test('it is refused while a computer works, but not for the sample computer', (t) => {
  const w = start(); t.after(w.close);
  const m = seed(w);
  const file = copyNow(w);
  const lease = w.db.prepare("INSERT INTO jobs (id, kind, project_id, machine_id, state, lease_until, created_at) VALUES (?, 'role', 'p1', ?, 'leased', 9999999999999, 1)");
  lease.run('real', m.machine_id);
  refused(w, file, 409, 'copy_back_working');
  w.db.exec("DELETE FROM jobs");
  w.db.exec("INSERT INTO machines (id, name) VALUES ('sample-machine', 'Sample machine')");
  lease.run('made-up', 'sample-machine');
  assert.doesNotThrow(() => putCopyBack(w.ctx, file));
});

test('a restoring file left by a crash goes at the next call', (t) => {
  const w = start(); t.after(w.close);
  const left = `.restoring-${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}.db`;
  for (const suffix of ['', '-journal', '-wal', '-shm']) writeFileSync(join(w.dir, left + suffix), 'left');
  mkdirSync(join(w.dir, '.restoring-mine'));
  assert.throws(() => putCopyBack(w.ctx, join(w.dir, 'not-there.db')));
  assert.deepEqual(restoringFiles(w), ['.restoring-mine']);
});

const sampleRows = (db: DatabaseSync) => ({
  projects: all(db, "SELECT id FROM projects WHERE id LIKE 'sample-%' ORDER BY id").length,
  machines: all(db, "SELECT id FROM machines WHERE name IN ('Sample machine', 'Live sample machine')").length,
  marker: all(db, "SELECT 1 FROM settings WHERE key='sample_data'").length,
});

test('sample data is as it was in the copy', (t) => {
  const w = start(); t.after(w.close);
  const m = seed(w);
  const without = copyNow(w);
  fillSampleData(w.db, Date.now());
  const filled = sampleRows(w.db);
  assert.ok(filled.projects === 3 && filled.machines > 0 && filled.marker === 1);
  const withIt = join(w.dir, 'with.db');
  copyFileSync(copyNow(w), withIt);

  putCopyBack(w.ctx, without);
  assert.deepEqual(sampleRows(w.db), { projects: 0, machines: 0, marker: 0 });
  assert.deepEqual(all<{ id: string }>(w.db, 'SELECT id FROM machines').map((r) => r.id), [m.machine_id]);
  assert.deepEqual(all(w.db, "SELECT id FROM providers WHERE id LIKE 'sample-%'"), []);
  sound(w.db);

  putCopyBack(w.ctx, withIt);
  assert.deepEqual(sampleRows(w.db), filled);
  sound(w.db);
  // The live sample's key went when its machine did, so it is set up again with a new one.
  assert.equal(addLiveSample(w.db, w.dir, Date.now()), true);
  const { liveMachine } = JSON.parse(one<{ value: string }>(w.db, "SELECT value FROM settings WHERE key='sample_data'").value) as { liveMachine: string };
  assert.ok(one(w.db, 'SELECT 1 AS found FROM api_tokens WHERE machine_id=?', liveMachine));
  assert.equal(removeSampleData(w.db), true, 'what came back can be removed again');
  assert.deepEqual(sampleRows(w.db), { projects: 0, machines: 0, marker: 0 });
});

test('every topic is told once after a restore', (t) => {
  const w = start(); t.after(w.close);
  seed(w, 'running');
  const file = copyNow(w);
  w.published.length = 0;
  putCopyBack(w.ctx, file);
  assert.deepEqual(w.published.map((m) => m.topic).sort(), TOPICS);
  assert.ok(w.published.every((m) => m.project === undefined));
});
