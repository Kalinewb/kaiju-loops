import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NEWER_DATA_WORDS, NewerDataError, UPDATE_COPIES, migrate, openData, openDb, schemaHash, userVersion } from '../server/db.ts';
import { LATEST_VERSION, MIGRATIONS } from '../server/migrations/index.ts';
import type { Migration } from '../server/migrations/index.ts';
import { PHASES } from '../server/migrations/001-first.ts';

// ---------------------------------------------------------------------------------------------------------------
// HOW TO ADD A MIGRATION (this file makes you do all three, or it fails):
//   1. Add server/migrations/00N-name.ts and list it in server/migrations/index.ts. Never edit an earlier migration.
//   2. Add the new schema's hash to SCHEMA_HASHES below (run the test once; it prints the hash it found).
//   3. Add an UPGRADES case for the schema you just left: rows written by that version, and what must still be true
//      of them after every later migration has run. "A schema change is a new numbered migration with a test that
//      upgrades every earlier schema" (AGENTS.md rule 5).
// ---------------------------------------------------------------------------------------------------------------

/** The pinned fingerprint of the whole schema as each version left it. */
const SCHEMA_HASHES: Record<number, string> = {
  1: '0ffd8651afd1a7c8b4f8e41e65ae57cc99dd6f9752de5c850721850351d05f01',
  2: '657ae8b79cbb7123130affff55295d3b03d702a8a83f040ed0bfd7dbaeeb9371',
  3: '347655cf87245cdfcc3f6e66c969ce58b3a5123c550fb72f94878b5459653eac',
  4: '467c322500a6aca3aaa96cfa4405edbcf61b1e77aaa12a720b93cf99c23a37fb',
  5: '7d6b021bdd77f353e831ed8b7aade782c52b6a886327da8b473a2a13a5f7519d',
  6: '106844b7b05ebfcf0f9fd86b7a7337df50e273b5ce6d3205b13981e05c9b500d',
  7: '81f7945c29ad37218e32a071307cb24c0bc341e6d9b9bd050124056a5e18c53f',
  8: '0fcea0f8b7bda12e0747dd60bbc7c9e1077be48bb559ae0a348d3b7d8ffe0b47',
  9: '96dc041c1902ce4863bfdd9c2fba04a00396e064f650663a075eea9e1d6b1747',
  10: 'f34b7b0adc7280651b8d099ef5f30202efc39760b7a376c5701f5a8d54ee37e5',
  11: '43411753c0720962e569189bf4376f4569f275b18852732813021d7a886d8ac6',
  12: '78f45b07f848f63c066e3222c0e105f3b5e6f22771e152c5f734604e6dd4a561',
  13: '1e64fc684047623bc50a1109050b7ccf36ab4d30b1f2ce0220b0859d060dca66',
  14: '42adccc8d1d62bbf53f45cdff942c04bfad06095850d70ed3f6ed3cd53fa5edd',
  15: 'e37974cca70f6e09696d55267d8390f82e94f77953b968e22f9e22613f5bb34e',
  16: 'd6043fbd9d67dcfd03fa7186caad407f0e5c197ad6b3f685ee96f3056d14d32e',
  17: '2812950577e1baf103aff9d906fd36ec8eb42318be13dbab0abe496082e31e62',
  18: '2812950577e1baf103aff9d906fd36ec8eb42318be13dbab0abe496082e31e62',
};

/** What the case for version 12 wrote, to compare with after the upgrade. */
const LOOP_TABLES = ['loops', 'people', 'tasks', 'attempts'];
const before12: Record<string, Record<string, unknown>[]> = {};

interface UpgradeCase { seed(db: DatabaseSync): void; check(db: DatabaseSync): void }

/** Version 1: a project with a task that went through an attempt and a wait, plus stored preferences and a token. */
const UPGRADES: Record<number, UpgradeCase> = {
  1: {
    seed(db) {
      db.exec(`
        INSERT INTO machines (id, name, state) VALUES ('m1', 'Laptop', 'ready');
        INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('p1', 'N', 'Notch', 'm1', 1000);
        INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, checks, created_at, updated_at)
          VALUES ('N-1', 'p1', 1, 'First task', 'ready', 1000, '[{"cmd":"npm test","expect":"exit0"}]', 1000, 1000);
        INSERT INTO attempts (id, task_id, n, started_at, ended_at, outcome, fail_code, fail_tech, fail_plain, fail_plain_by, counted)
          VALUES ('a1', 'N-1', 1, 1000, 2000, 'checks_failed', 'checks_failed', 'npm test (exit 1)', 'The tests did not pass.', 'template', 1);
        INSERT INTO phases (id, task_id, attempt_id, project_id, phase, cause_code, cause_tech, cause_plain, cause_plain_by, started_at)
          VALUES ('ph1', 'N-1', 'a1', 'p1', 'waiting_tests', 'waiting_tests', 'waiting for the tests', 'Waiting for the tests.', 'template', 2000);
        INSERT INTO prefs (user_id, key, value) VALUES ('owner', 'mode', 'advanced');
        INSERT INTO settings (key, value) VALUES ('kept', 'yes');
      `);
    },
    check(db) {
      const one = (sql: string) => db.prepare(sql).get() as Record<string, unknown>;
      assert.equal(one("SELECT title FROM tasks WHERE id='N-1'").title, 'First task');
      assert.equal(one("SELECT checks FROM tasks WHERE id='N-1'").checks, '[{"cmd":"npm test","expect":"exit0"}]');
      assert.equal(one("SELECT fail_plain, counted FROM attempts WHERE id='a1'").fail_plain, 'The tests did not pass.');
      assert.equal(one("SELECT cause_plain FROM phases WHERE id='ph1'").cause_plain, 'Waiting for the tests.');
      assert.equal(one("SELECT value FROM prefs WHERE key='mode'").value, 'advanced');
      assert.equal(one("SELECT value FROM settings WHERE key='kept'").value, 'yes');
      assert.equal(one("SELECT name FROM machines WHERE id='m1'").name, 'Laptop');
      // Version 2: what was there keeps its data and gets empty path lists.
      assert.deepEqual({ ...one("SELECT name, protected_paths, test_paths, append_only_paths FROM projects WHERE id='p1'") },
        { name: 'Notch', protected_paths: '[]', test_paths: '[]', append_only_paths: '[]' });
      assert.deepEqual({ ...one("SELECT title, allow_paths, owner_allow_paths FROM tasks WHERE id='N-1'") },
        { title: 'First task', allow_paths: '[]', owner_allow_paths: '[]' });
    },
  },
  // Version 2: a queued, a leased and a done job, a model run and a check run that point at jobs. Version 3 rebuilds the
  // jobs table, so every job and every row that refers to one must come through with its values.
  2: {
    seed(db) {
      db.exec(`
        INSERT INTO machines (id, name, state) VALUES ('m1', 'Laptop', 'ready');
        INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('p1', 'N', 'Notch', 'm1', 1000);
        INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, checks, created_at, updated_at)
          VALUES ('N-1', 'p1', 1, 'First task', 'ready', 1000, '[{"cmd":"npm test","expect":"exit0"}]', 1000, 1000);
        INSERT INTO attempts (id, task_id, n, started_at) VALUES ('a1', 'N-1', 1, 1000);
        INSERT INTO jobs (id, kind, task_id, attempt_id, project_id, machine_id, priority, payload, state, lease_until, created_at, started_at, ended_at, result)
          VALUES ('j-queued', 'build', 'N-1', 'a1', 'p1', 'm1', 2, '{"n":1}', 'queued', NULL, 1100, NULL, NULL, NULL),
                 ('j-leased', 'checks', 'N-1', 'a1', 'p1', 'm1', 1, '{"n":2}', 'leased', 5000, 1200, 1300, NULL, NULL),
                 ('j-done', 'batch', NULL, NULL, 'p1', NULL, 0, '{}', 'done', NULL, 1400, 1500, 1600, '{"ok":true}');
        INSERT INTO model_runs (id, job_id, attempt_id, task_id, project_id, role, started_at, state)
          VALUES ('mr1', 'j-leased', 'a1', 'N-1', 'p1', 'builder', 1300, 'ok');
        INSERT INTO check_runs (id, job_id, attempt_id, layer, cmd, ok)
          VALUES ('cr1', 'j-done', NULL, 'full', 'npm test', 1);
      `);
    },
    check(db) {
      const rows = (sql: string) => db.prepare(sql).all().map((r) => ({ ...r }));
      assert.deepEqual(rows('SELECT * FROM jobs ORDER BY id'), [
        { id: 'j-done', kind: 'batch', task_id: null, attempt_id: null, project_id: 'p1', machine_id: null, priority: 0, payload: '{}', state: 'done', lease_until: null, created_at: 1400, started_at: 1500, ended_at: 1600, result: '{"ok":true}' },
        { id: 'j-leased', kind: 'checks', task_id: 'N-1', attempt_id: 'a1', project_id: 'p1', machine_id: 'm1', priority: 1, payload: '{"n":2}', state: 'leased', lease_until: 5000, created_at: 1200, started_at: 1300, ended_at: null, result: null },
        { id: 'j-queued', kind: 'build', task_id: 'N-1', attempt_id: 'a1', project_id: 'p1', machine_id: 'm1', priority: 2, payload: '{"n":1}', state: 'queued', lease_until: null, created_at: 1100, started_at: null, ended_at: null, result: null },
      ]);
      assert.deepEqual(rows("SELECT id, job_id, role, started_at FROM model_runs"), [{ id: 'mr1', job_id: 'j-leased', role: 'builder', started_at: 1300 }]);
      assert.deepEqual(rows("SELECT id, job_id, layer, cmd, ok FROM check_runs"), [{ id: 'cr1', job_id: 'j-done', layer: 'full', cmd: 'npm test', ok: 1 }]);
      // Version 3: the job table now takes the bisect kind.
      db.exec("INSERT INTO jobs (id, kind, project_id, created_at) VALUES ('j-bisect', 'bisect', 'p1', 2000)");
    },
  },
  // Version 3: a project with a name, a stage and protected paths, and a task. Version 4 adds the approvals list, which
  // every project must get as the default and which only takes JSON.
  3: {
    seed(db) {
      db.exec(`
        INSERT INTO machines (id, name, state) VALUES ('m1', 'Laptop', 'ready');
        INSERT INTO projects (id, key, name, machine_id, stage, protected_paths, created_at)
          VALUES ('p1', 'N', 'Notch', 'm1', 'maintained', '["server/**","docs/**"]', 1000);
        INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, checks, created_at, updated_at)
          VALUES ('N-1', 'p1', 1, 'First task', 'ready', 1000, '[{"cmd":"npm test","expect":"exit0"}]', 1000, 1000);
      `);
    },
    check(db) {
      const one = (sql: string) => ({ ...db.prepare(sql).get() as Record<string, unknown> });
      assert.deepEqual(one("SELECT key, name, machine_id, stage, protected_paths, created_at FROM projects WHERE id='p1'"),
        { key: 'N', name: 'Notch', machine_id: 'm1', stage: 'maintained', protected_paths: '["server/**","docs/**"]', created_at: 1000 });
      assert.equal(one("SELECT approvals FROM projects WHERE id='p1'").approvals, '["high_risk"]');
      assert.equal(one("SELECT title FROM tasks WHERE id='N-1'").title, 'First task');
      // Version 4: only JSON is stored, and an empty list (approvals off) is a value like any other.
      assert.throws(() => db.exec("UPDATE projects SET approvals = 'high_risk' WHERE id='p1'"), /CHECK constraint failed/);
      assert.equal(one("SELECT approvals FROM projects WHERE id='p1'").approvals, '["high_risk"]');
      db.exec("UPDATE projects SET approvals = '[]' WHERE id='p1'");
      assert.equal(one("SELECT approvals FROM projects WHERE id='p1'").approvals, '[]');
    },
  },
  // Version 4: a loop with every column set away from its default. Version 5 rebuilds the loops table to widen the goal
  // list, so the row must come through with every value, the four pace modes must be storable, and a made-up goal must
  // still be refused.
  4: {
    seed(db) {
      db.exec(`
        INSERT INTO machines (id, name, state) VALUES ('m1', 'Laptop', 'ready');
        INSERT INTO presets (id, name, line, builtin) VALUES ('pre1', 'Small team', 'A small team', 1);
        INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('p1', 'N', 'Notch', 'm1', 1000);
        INSERT INTO loops (project_id, state, preset_id, goal, finish_by, week_share, engineers_max, batch_merges, batch_age_s, max_attempts,
                           state_reason_code, state_reason_tech, state_reason_plain, state_reason_plain_by)
          VALUES ('p1', 'running', 'pre1', 'fast', 9000, 75, 3, 7, 100, 4,
                  'started', 'started by the owner', 'You started it.', 'template');
      `);
    },
    check(db) {
      const one = (sql: string) => ({ ...db.prepare(sql).get() as Record<string, unknown> });
      assert.deepEqual(one("SELECT * FROM loops WHERE project_id='p1'"), {
        project_id: 'p1', state: 'running', preset_id: 'pre1', goal: 'fast', finish_by: 9000, week_share: 75, engineers_max: 3,
        batch_merges: 7, batch_age_s: 100, max_attempts: 4,
        state_reason_code: 'started', state_reason_tech: 'started by the owner', state_reason_plain: 'You started it.', state_reason_plain_by: 'template',
        stuck_failures: null, stuck_hours: null, started_at: null,
        id: 'p1', name: 'Build', job: 'build', wakes: 'always', wakes_arg: null, reserve_pct: 0, sort: 0, of_team: 0,
        asked_at: null, asked_people: null,
      });
      // Version 5: the four pace modes can be stored, and any other word is still refused.
      for (const goal of ['five_hour', 'week', 'half', 'full', 'steady', 'fast']) {
        db.prepare("UPDATE loops SET goal = ? WHERE project_id='p1'").run(goal);
        assert.equal(one("SELECT goal FROM loops WHERE project_id='p1'").goal, goal);
      }
      assert.throws(() => db.exec("UPDATE loops SET goal = 'turbo' WHERE project_id='p1'"), /CHECK constraint failed/);
      // A loop made with nothing but its project still gets the old defaults, and the references still hold.
      db.exec("INSERT INTO projects (id, key, name, created_at) VALUES ('p2', 'M', 'Other', 2000)");
      db.exec("INSERT INTO loops (project_id) VALUES ('p2')");
      assert.deepEqual(one("SELECT state, goal, week_share, engineers_max FROM loops WHERE project_id='p2'"),
        { state: 'setting_up', goal: 'steady', week_share: 50, engineers_max: 2 });
      assert.throws(() => db.exec("INSERT INTO loops (project_id) VALUES ('nobody')"), /FOREIGN KEY constraint failed/);
      db.exec("DELETE FROM projects WHERE id='p2'");
      assert.equal(db.prepare("SELECT count(*) AS n FROM loops WHERE project_id='p2'").get()!.n, 0);
    },
  },
  // Version 5: a loop on a pace-mode goal with every column set away from its default. Version 6 adds the loop's own stuck
  // limits, so the row must come through with every value, and both limits start empty (NULL means the default) and take
  // whole numbers.
  5: {
    seed(db) {
      db.exec(`
        INSERT INTO machines (id, name, state) VALUES ('m1', 'Laptop', 'ready');
        INSERT INTO presets (id, name, line, builtin) VALUES ('pre1', 'Small team', 'A small team', 1);
        INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('p1', 'N', 'Notch', 'm1', 1000);
        INSERT INTO loops (project_id, state, preset_id, goal, finish_by, week_share, engineers_max, batch_merges, batch_age_s, max_attempts,
                           state_reason_code, state_reason_tech, state_reason_plain, state_reason_plain_by)
          VALUES ('p1', 'stopped', 'pre1', 'week', 9000, 75, 3, 7, 100, 4,
                  'stopped', 'stopped by the owner', 'You stopped it.', 'template');
      `);
    },
    check(db) {
      const one = (sql: string) => ({ ...db.prepare(sql).get() as Record<string, unknown> });
      assert.deepEqual(one("SELECT * FROM loops WHERE project_id='p1'"), {
        project_id: 'p1', state: 'stopped', preset_id: 'pre1', goal: 'week', finish_by: 9000, week_share: 75, engineers_max: 3,
        batch_merges: 7, batch_age_s: 100, max_attempts: 4,
        state_reason_code: 'stopped', state_reason_tech: 'stopped by the owner', state_reason_plain: 'You stopped it.', state_reason_plain_by: 'template',
        stuck_failures: null, stuck_hours: null, started_at: null,
        id: 'p1', name: 'Build', job: 'build', wakes: 'always', wakes_arg: null, reserve_pct: 0, sort: 0, of_team: 0,
        asked_at: null, asked_people: null,
      });
      // Version 6: both limits can be set to whole numbers, and can be emptied again.
      db.exec("UPDATE loops SET stuck_failures = 3, stuck_hours = 12 WHERE project_id='p1'");
      assert.deepEqual(one("SELECT stuck_failures, stuck_hours FROM loops WHERE project_id='p1'"), { stuck_failures: 3, stuck_hours: 12 });
      db.exec("UPDATE loops SET stuck_failures = NULL, stuck_hours = NULL WHERE project_id='p1'");
      assert.deepEqual(one("SELECT stuck_failures, stuck_hours FROM loops WHERE project_id='p1'"), { stuck_failures: null, stuck_hours: null });
    },
  },
  // Version 6: a task's history with lines of several kinds and both recorded wordings. Version 7 rebuilds `events` to accept one
  // more kind ('hint_read'), so every line must come through with its id and texts, the two indexes must still be there,
  // and a 'hint_read' line can be written afterwards while a kind nobody knows is still refused.
  6: {
    seed(db) {
      db.exec(`
        INSERT INTO machines (id, name, state) VALUES ('m1', 'Laptop', 'ready');
        INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('p1', 'N', 'Notch', 'm1', 1000);
        INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, checks, created_at, updated_at)
          VALUES ('N-1', 'p1', 1, 'First task', 'ready', 1000, '[{"cmd":"npm test","expect":"exit0"}]', 1000, 1000);
        INSERT INTO events (id, at, project_id, task_id, actor_kind, actor_id, kind, text_code, text_tech, text_plain, text_plain_by, data)
          VALUES ('e1', 1100, 'p1', 'N-1', 'runner', 'm1', 'assigned', 'assign_rule', 'rule matched: a', 'Your rule decided this: a.', 'template', '{"n":1}'),
                 ('e2', 1200, 'p1', 'N-1', 'system', NULL, 'question', NULL, NULL, NULL, NULL, '{}'),
                 ('e3', 1300, 'p1', NULL, 'owner', NULL, 'red', 'red_main_development', 'main is red', 'The main line is broken.', 'template', '{"red":"abc"}');
      `);
    },
    check(db) {
      const rows = db.prepare('SELECT id, at, project_id, task_id, actor_kind, actor_id, kind, text_code, text_tech, text_plain, text_plain_by, data FROM events ORDER BY id').all().map((r) => ({ ...r }));
      assert.deepEqual(rows, [
        { id: 'e1', at: 1100, project_id: 'p1', task_id: 'N-1', actor_kind: 'runner', actor_id: 'm1', kind: 'assigned', text_code: 'assign_rule', text_tech: 'rule matched: a', text_plain: 'Your rule decided this: a.', text_plain_by: 'template', data: '{"n":1}' },
        { id: 'e2', at: 1200, project_id: 'p1', task_id: 'N-1', actor_kind: 'system', actor_id: null, kind: 'question', text_code: null, text_tech: null, text_plain: null, text_plain_by: null, data: '{}' },
        { id: 'e3', at: 1300, project_id: 'p1', task_id: null, actor_kind: 'owner', actor_id: null, kind: 'red', text_code: 'red_main_development', text_tech: 'main is red', text_plain: 'The main line is broken.', text_plain_by: 'template', data: '{"red":"abc"}' },
      ]);
      const names = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='events' AND name LIKE 'idx_%' ORDER BY name").all().map((r) => r.name);
      assert.deepEqual(names, ['idx_events_project', 'idx_events_task']);
      // The new kind can be written, with the default for the data; an unknown kind and a bad actor are still refused.
      db.exec(`INSERT INTO events (id, at, project_id, task_id, actor_kind, kind, text_code, text_tech, text_plain, text_plain_by)
                 VALUES ('e4', 1400, 'p1', 'N-1', 'system', 'hint_read', 'hint_read', 'tech', 'Plain.', 'template')`);
      assert.deepEqual({ ...db.prepare("SELECT kind, data FROM events WHERE id='e4'").get() }, { kind: 'hint_read', data: '{}' });
      assert.throws(() => db.exec("INSERT INTO events (id, at, actor_kind, kind) VALUES ('e5', 1, 'system', 'nonsense')"), /CHECK constraint failed/);
      assert.throws(() => db.exec("INSERT INTO events (id, at, actor_kind, kind) VALUES ('e5', 1, 'robot', 'moved')"), /CHECK constraint failed/);
      assert.throws(() => db.exec("INSERT INTO events (id, at, task_id, actor_kind, kind) VALUES ('e5', 1, 'nobody', 'system', 'moved')"), /FOREIGN KEY constraint failed/);
    },
  },
  // Version 7 had no start time on a loop. A loop row written then keeps every column it had, and its started_at is NULL
  // ("started before schema 8, or never"); a time can be written to it afterwards, and a loop made later also starts as NULL.
  7: {
    seed(db) {
      db.exec(`
        INSERT INTO machines (id, name, state) VALUES ('m1', 'Laptop', 'ready');
        INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('p1', 'N', 'Notch', 'm1', 1000), ('p2', 'V', 'Vibe', 'm1', 1000);
        INSERT INTO loops (project_id, state, goal, engineers_max, state_reason_code, state_reason_tech, state_reason_plain, state_reason_plain_by)
          VALUES ('p1', 'running', 'fast', 3, 'loop_running', 'running with 3 engineers', 'The loop is running with 3 engineers.', 'template');
        INSERT INTO loops (project_id) VALUES ('p2');
      `);
    },
    check(db) {
      const rows = db.prepare('SELECT project_id, state, goal, engineers_max, week_share, batch_merges, max_attempts, state_reason_code, state_reason_tech, state_reason_plain, state_reason_plain_by, started_at FROM loops ORDER BY project_id').all().map((r) => ({ ...r }));
      assert.deepEqual(rows, [
        { project_id: 'p1', state: 'running', goal: 'fast', engineers_max: 3, week_share: 50, batch_merges: 5, max_attempts: 3, state_reason_code: 'loop_running', state_reason_tech: 'running with 3 engineers', state_reason_plain: 'The loop is running with 3 engineers.', state_reason_plain_by: 'template', started_at: null },
        { project_id: 'p2', state: 'setting_up', goal: 'steady', engineers_max: 2, week_share: 50, batch_merges: 5, max_attempts: 3, state_reason_code: null, state_reason_tech: null, state_reason_plain: null, state_reason_plain_by: null, started_at: null },
      ]);
      db.exec("UPDATE loops SET started_at=5000 WHERE project_id='p1'");
      assert.equal(db.prepare("SELECT started_at FROM loops WHERE project_id='p1'").get()?.started_at, 5000);
    },
  },
  // Version 8: a task's history and a project's own lines, written before 'ramp' and 'loop' were kinds. Version 9 rebuilds `events` to
  // accept both, so every line must come through with its id and texts, the two indexes must still be there, and a 'ramp'
  // and a 'loop' line can be written afterwards while a kind nobody knows is still refused.
  8: {
    seed(db) {
      db.exec(`
        INSERT INTO machines (id, name, state) VALUES ('m1', 'Laptop', 'ready');
        INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('p1', 'N', 'Notch', 'm1', 1000);
        INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, checks, created_at, updated_at)
          VALUES ('N-1', 'p1', 1, 'First task', 'ready', 1000, '[{"cmd":"npm test","expect":"exit0"}]', 1000, 1000);
        INSERT INTO events (id, at, project_id, task_id, actor_kind, actor_id, kind, text_code, text_tech, text_plain, text_plain_by, data)
          VALUES ('e1', 1100, 'p1', 'N-1', 'runner', 'm1', 'assigned', 'assign_rule', 'rule matched: a', 'Your rule decided this: a.', 'template', '{"n":1}'),
                 ('e2', 1200, 'p1', 'N-1', 'system', NULL, 'hint_read', 'hint_read', 'hint read', 'Your hint was read before this attempt started.', 'template', '{"attempt":2}'),
                 ('e3', 1300, 'p1', NULL, 'owner', NULL, 'red', 'red_main_development', 'main is red', 'The main line is broken.', 'template', '{"red":"abc"}');
      `);
    },
    check(db) {
      const rows = db.prepare('SELECT id, at, project_id, task_id, actor_kind, actor_id, kind, text_code, text_tech, text_plain, text_plain_by, data FROM events ORDER BY id').all().map((r) => ({ ...r }));
      assert.deepEqual(rows, [
        { id: 'e1', at: 1100, project_id: 'p1', task_id: 'N-1', actor_kind: 'runner', actor_id: 'm1', kind: 'assigned', text_code: 'assign_rule', text_tech: 'rule matched: a', text_plain: 'Your rule decided this: a.', text_plain_by: 'template', data: '{"n":1}' },
        { id: 'e2', at: 1200, project_id: 'p1', task_id: 'N-1', actor_kind: 'system', actor_id: null, kind: 'hint_read', text_code: 'hint_read', text_tech: 'hint read', text_plain: 'Your hint was read before this attempt started.', text_plain_by: 'template', data: '{"attempt":2}' },
        { id: 'e3', at: 1300, project_id: 'p1', task_id: null, actor_kind: 'owner', actor_id: null, kind: 'red', text_code: 'red_main_development', text_tech: 'main is red', text_plain: 'The main line is broken.', text_plain_by: 'template', data: '{"red":"abc"}' },
      ]);
      const names = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='events' AND name LIKE 'idx_%' ORDER BY name").all().map((r) => r.name);
      assert.deepEqual(names, ['idx_events_project', 'idx_events_task']);
      // Both new kinds can be written, with the default for the data; an unknown kind and a bad actor are still refused.
      db.exec(`INSERT INTO events (id, at, project_id, task_id, actor_kind, kind, text_code, text_tech, text_plain, text_plain_by)
                 VALUES ('e4', 1400, 'p1', NULL, 'system', 'ramp', 'ramp_step', 'tech', 'Plain.', 'template'),
                        ('e5', 1500, 'p1', NULL, 'system', 'loop', 'loop_started', 'tech', 'Plain.', 'template')`);
      assert.deepEqual(db.prepare("SELECT kind, data FROM events WHERE id IN ('e4','e5') ORDER BY id").all().map((r) => ({ ...r })), [{ kind: 'ramp', data: '{}' }, { kind: 'loop', data: '{}' }]);
      assert.throws(() => db.exec("INSERT INTO events (id, at, actor_kind, kind) VALUES ('e6', 1, 'system', 'nonsense')"), /CHECK constraint failed/);
      assert.throws(() => db.exec("INSERT INTO events (id, at, actor_kind, kind) VALUES ('e6', 1, 'robot', 'moved')"), /CHECK constraint failed/);
      assert.throws(() => db.exec("INSERT INTO events (id, at, task_id, actor_kind, kind) VALUES ('e6', 1, 'nobody', 'system', 'ramp')"), /FOREIGN KEY constraint failed/);
    },
  },
  // Version 9: a project had one loop, keyed by its project. Version 10 gives the loop its own id, name, job and wake-up rule, and
  // points people and attempts at it. A project without a loop row leaves its people and attempts without one.
  9: {
    seed(db) {
      db.exec(`
        INSERT INTO machines (id, name, state) VALUES ('m1', 'Laptop', 'ready');
        INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('p1', 'N', 'Notch', 'm1', 1000), ('p2', 'V', 'Vibe', 'm1', 1000);
        INSERT INTO loops (project_id, state, started_at, stuck_failures, stuck_hours) VALUES ('p1', 'running', 5000, 4, 12);
        INSERT INTO people (id, project_id, template, name) VALUES ('pe1', 'p1', 'engineer', 'Ada'), ('pe2', 'p2', 'engineer', 'Bo');
        INSERT INTO tasks (id, project_id, seq, title, stage_since, created_at, updated_at)
          VALUES ('N-1', 'p1', 1, 'First task', 1000, 1000, 1000), ('V-1', 'p2', 1, 'Other task', 1000, 1000, 1000);
        INSERT INTO attempts (id, task_id, n, person_id, started_at) VALUES ('a1', 'N-1', 1, 'pe1', 1000), ('a2', 'V-1', 1, 'pe2', 1000);
      `);
    },
    check(db) {
      const rows = (sql: string) => db.prepare(sql).all().map((r) => ({ ...r }));
      assert.deepEqual(rows('SELECT id, project_id, state, started_at, stuck_failures, stuck_hours, name, job, wakes FROM loops'),
        [{ id: 'p1', project_id: 'p1', state: 'running', started_at: 5000, stuck_failures: 4, stuck_hours: 12, name: 'Build', job: 'build', wakes: 'always' }]);
      assert.deepEqual(rows('SELECT id, name, loop_id FROM people ORDER BY id'), [{ id: 'pe1', name: 'Ada', loop_id: 'p1' }, { id: 'pe2', name: 'Bo', loop_id: null }]);
      assert.deepEqual(rows('SELECT id, person_id, loop_id FROM attempts ORDER BY id'), [{ id: 'a1', person_id: 'pe1', loop_id: 'p1' }, { id: 'a2', person_id: 'pe2', loop_id: null }]);
    },
  },
  // Version 10: two projects, the Build loop and a second loop, and people and attempts with and without a loop. Version 11
  // only indexes `loop_id`, so every row keeps it, and removing the second loop empties it for that loop's rows alone.
  10: {
    seed(db) {
      db.exec(`
        INSERT INTO machines (id, name, state) VALUES ('m1', 'Laptop', 'ready');
        INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('p1', 'N', 'Notch', 'm1', 1000), ('p2', 'V', 'Vibe', 'm1', 1000);
        INSERT INTO loops (project_id) VALUES ('p1'), ('p2');
        INSERT INTO loops (id, project_id, name, job, sort) VALUES ('l2', 'p1', 'Upkeep', 'maintain', 1);
        INSERT INTO people (id, project_id, template, name, loop_id)
          VALUES ('pe1', 'p1', 'engineer', 'Ada', 'p1'), ('pe2', 'p1', 'engineer', 'Bo', 'l2'), ('pe3', 'p2', 'engineer', 'Cy', NULL);
        INSERT INTO tasks (id, project_id, seq, title, stage_since, created_at, updated_at)
          VALUES ('N-1', 'p1', 1, 'First task', 1000, 1000, 1000), ('V-1', 'p2', 1, 'Other task', 1000, 1000, 1000);
        INSERT INTO attempts (id, task_id, n, person_id, started_at, loop_id)
          VALUES ('a1', 'N-1', 1, 'pe1', 1000, 'p1'), ('a2', 'N-1', 2, 'pe2', 2000, 'l2'), ('a3', 'V-1', 1, 'pe3', 1000, NULL);
      `);
    },
    check(db) {
      const rows = (sql: string) => db.prepare(sql).all().map((r) => ({ ...r }));
      const people = () => rows('SELECT id, name, loop_id FROM people ORDER BY id');
      const attempts = () => rows('SELECT id, task_id, n, person_id, started_at, loop_id FROM attempts ORDER BY id');
      assert.deepEqual(rows('SELECT id, project_id, name, job, sort FROM loops ORDER BY id'), [
        { id: 'l2', project_id: 'p1', name: 'Upkeep', job: 'maintain', sort: 1 },
        { id: 'p1', project_id: 'p1', name: 'Build', job: 'build', sort: 0 },
        { id: 'p2', project_id: 'p2', name: 'Build', job: 'build', sort: 0 },
      ]);
      assert.deepEqual(people(), [{ id: 'pe1', name: 'Ada', loop_id: 'p1' }, { id: 'pe2', name: 'Bo', loop_id: 'l2' }, { id: 'pe3', name: 'Cy', loop_id: null }]);
      assert.deepEqual(attempts(), [
        { id: 'a1', task_id: 'N-1', n: 1, person_id: 'pe1', started_at: 1000, loop_id: 'p1' },
        { id: 'a2', task_id: 'N-1', n: 2, person_id: 'pe2', started_at: 2000, loop_id: 'l2' },
        { id: 'a3', task_id: 'V-1', n: 1, person_id: 'pe3', started_at: 1000, loop_id: null },
      ]);
      db.exec("DELETE FROM loops WHERE id='l2'");
      assert.deepEqual(people().map((r) => r.loop_id), ['p1', null, null]);
      assert.deepEqual(attempts().map((r) => r.loop_id), ['p1', null, null]);
    },
  },
  // Version 11: a project with a goal, an idea and a change in the undo log. Version 12 adds the plan items: what was there
  // stays, the new table starts empty, takes only the stated values, and goes with its project.
  11: {
    seed(db) {
      db.exec(`
        INSERT INTO machines (id, name, state) VALUES ('m1', 'Laptop', 'ready');
        INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('p1', 'N', 'Notch', 'm1', 1000);
        INSERT INTO goals (id, project_id, rank, title, created_at) VALUES ('g1', 'p1', 1, 'Live board', 1000);
        INSERT INTO ideas (id, project_id, text, created_at) VALUES ('i1', 'p1', 'Dark mode', 1000);
        INSERT INTO changes (id, at, actor, via, table_name, row_id, before, after) VALUES ('c1', 1000, 'owner', 'login', 'goals', 'g1', NULL, '{}');
      `);
    },
    check(db) {
      const one = (sql: string) => ({ ...db.prepare(sql).get() as Record<string, unknown> });
      assert.deepEqual(one('SELECT title, rank FROM goals'), { title: 'Live board', rank: 1 });
      assert.deepEqual(one('SELECT text, state FROM ideas'), { text: 'Dark mode', state: 'new' });
      assert.equal(one('SELECT table_name FROM changes').table_name, 'goals');
      assert.equal(one('SELECT count(*) AS n FROM plan_items').n, 0);
      const add = (id: string, kind: string, askedBy: string, slice: number | null, state = 'open', project = 'p1') =>
        db.prepare("INSERT INTO plan_items (id, project_id, kind, text, asked_by, slice, state, rank, created_at) VALUES (?,?,?,'x',?,?,?,1,1)").run(id, project, kind, askedBy, slice, state);
      add('a', 'part', 'owner', 1);
      add('b', 'promise', 'ai', null, 'done');
      add('c', 'not_included', 'ai', null, 'dropped');
      assert.deepEqual(one("SELECT drop_suggested, state FROM plan_items WHERE id='a'"), { drop_suggested: null, state: 'open' });
      for (const bad of [() => add('d', 'wish', 'owner', 1), () => add('d', 'part', 'model', 1), () => add('d', 'part', 'owner', null), () => add('d', 'part', 'owner', 0),
        () => add('d', 'promise', 'owner', 1.5), () => add('d', 'not_included', 'owner', 1), () => add('d', 'part', 'owner', 1, 'gone')]) {
        assert.throws(bad, /CHECK constraint failed/);
      }
      assert.throws(() => add('d', 'part', 'owner', 1, 'open', 'nobody'), /FOREIGN KEY constraint failed/);
      db.exec("DELETE FROM projects WHERE id='p1'");
      assert.equal(one('SELECT count(*) AS n FROM plan_items').n, 0);
    },
  },
  // Version 12: two projects with a Build loop each and a second loop, and people and attempts whose loop is one of their
  // own project, none, or one of the other project (nothing refused that yet). Version 13 takes only the last kind away.
  12: {
    seed(db) {
      db.exec(`
        INSERT INTO machines (id, name, state) VALUES ('m1', 'Laptop', 'ready');
        INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('p1', 'N', 'Notch', 'm1', 1000), ('p2', 'V', 'Vibe', 'm1', 1000);
        INSERT INTO loops (project_id) VALUES ('p1'), ('p2');
        INSERT INTO loops (id, project_id, name, job, sort) VALUES ('l2', 'p1', 'Upkeep', 'maintain', 1);
        INSERT INTO people (id, project_id, template, name, loop_id)
          VALUES ('pe1', 'p1', 'engineer', 'Ada', 'p1'), ('pe2', 'p1', 'engineer', 'Bo', 'l2'), ('pe3', 'p2', 'engineer', 'Cy', 'p2'),
                 ('pe4', 'p1', 'engineer', 'Di', NULL), ('pe5', 'p1', 'engineer', 'Ed', 'p2'), ('pe6', 'p2', 'engineer', 'Fay', 'l2');
        INSERT INTO tasks (id, project_id, seq, title, stage_since, created_at, updated_at)
          VALUES ('N-1', 'p1', 1, 'First task', 1000, 1000, 1000), ('V-1', 'p2', 1, 'Other task', 1000, 1000, 1000);
        INSERT INTO attempts (id, task_id, n, person_id, started_at, loop_id)
          VALUES ('a1', 'N-1', 1, 'pe1', 1000, 'p1'), ('a2', 'N-1', 2, 'pe2', 2000, 'l2'), ('a3', 'V-1', 1, 'pe3', 1000, 'p2'),
                 ('a4', 'N-1', 3, 'pe4', 3000, NULL), ('a5', 'N-1', 4, 'pe5', 4000, 'p2'), ('a6', 'V-1', 2, 'pe6', 2000, 'l2');
      `);
      for (const table of LOOP_TABLES) before12[table] = db.prepare(`SELECT * FROM ${table} ORDER BY id`).all().map((r) => ({ ...r }));
    },
    check(db) {
      const wrong = new Set(['pe5', 'pe6', 'a5', 'a6']);
      for (const table of LOOP_TABLES) {
        const columns = Object.keys(before12[table][0]).join(', ');
        const expected = before12[table].map((r) => (wrong.has(String(r.id)) ? { ...r, loop_id: null } : r));
        assert.deepEqual(db.prepare(`SELECT ${columns} FROM ${table} ORDER BY id`).all().map((r) => ({ ...r })), expected, table);
      }
      assert.deepEqual(db.prepare('SELECT loop_id FROM people ORDER BY id').all().map((r) => r.loop_id), ['p1', 'l2', 'p2', null, null, null]);
      assert.deepEqual(db.prepare('SELECT loop_id FROM attempts ORDER BY id').all().map((r) => r.loop_id), ['p1', 'l2', 'p2', null, null, null]);
    },
  },
  13: {
    seed(db) {
      db.exec(`
        INSERT INTO machines (id, name, state) VALUES ('m1', 'Laptop', 'ready');
        INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('p1', 'N', 'Notch', 'm1', 1000);
        INSERT INTO loops (id, project_id, state, goal, week_share, started_at) VALUES ('p1', 'p1', 'running', 'fast', 40, 1000);
        INSERT INTO people (id, project_id, template, name, may, runs, runs_arg, loop_id)
          VALUES ('pe1', 'p1', 'engineer', 'Ada', 'code', 'always', NULL, 'p1'),
                 ('pe2', 'p1', 'performance-auditor', 'Bo', 'tasks', 'daily', NULL, NULL);
      `);
    },
    check(db) {
      const loop = db.prepare("SELECT * FROM loops WHERE job='check'").get()!;
      assert.deepEqual([loop.name, loop.wakes, loop.of_team, loop.state, loop.goal, loop.week_share, loop.started_at, loop.reserve_pct],
        ['Daily checks', 'daily', 1, 'running', 'fast', 40, 1000, 0]);
      assert.deepEqual(db.prepare('SELECT id, loop_id, runs FROM people ORDER BY id').all().map((r) => ({ ...r })),
        [{ id: 'pe1', loop_id: 'p1', runs: 'always' }, { id: 'pe2', loop_id: loop.id, runs: 'daily' }]);
    },
  },
  // Version 14: a project with a Build loop and a checking loop that looks when asked. Version 15 adds the time of the last
  // ask: both keep their values and were never asked.
  14: {
    seed(db) {
      db.exec(`
        INSERT INTO machines (id, name, state) VALUES ('m1', 'Laptop', 'ready');
        INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('p1', 'N', 'Notch', 'm1', 1000);
        INSERT INTO loops (id, project_id, state, started_at) VALUES ('p1', 'p1', 'running', 1000);
        INSERT INTO loops (id, project_id, name, job, state, wakes, sort) VALUES ('c1', 'p1', 'Checks when you ask', 'check', 'running', 'on_ask', 1);
      `);
    },
    check(db) {
      assert.deepEqual(db.prepare('SELECT id, state, wakes, started_at, asked_at FROM loops ORDER BY sort').all().map((r) => ({ ...r })),
        [{ id: 'p1', state: 'running', wakes: 'always', started_at: 1000, asked_at: null },
          { id: 'c1', state: 'running', wakes: 'on_ask', started_at: null, asked_at: null }]);
    },
  },
  // Version 15: a checking loop with an ask, and one that was never asked. Version 16 adds who the ask covers: the people
  // who work in the loop, and nobody for a loop without an ask.
  15: {
    seed(db) {
      db.exec(`
        INSERT INTO machines (id, name, state) VALUES ('m1', 'Laptop', 'ready');
        INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('p1', 'N', 'Notch', 'm1', 1000);
        INSERT INTO loops (id, project_id, state) VALUES ('p1', 'p1', 'running');
        INSERT INTO loops (id, project_id, name, job, state, wakes, sort, asked_at) VALUES
          ('c1', 'p1', 'Asked', 'check', 'running', 'on_ask', 1, 5000),
          ('c2', 'p1', 'Never asked', 'check', 'running', 'on_ask', 2, NULL);
        INSERT INTO people (id, project_id, template, name, may, working, loop_id) VALUES
          ('pe1', 'p1', 'polish-auditor', 'Ada', 'tasks', 1, 'c1'),
          ('pe2', 'p1', 'security-auditor', 'Bo', 'tasks', 0, 'c1'),
          ('pe3', 'p1', 'polish-auditor', 'Cy', 'tasks', 1, 'c2');
      `);
    },
    check(db) {
      assert.deepEqual(db.prepare('SELECT id, asked_at, asked_people FROM loops ORDER BY sort').all().map((r) => ({ ...r })),
        [{ id: 'p1', asked_at: null, asked_people: null },
          { id: 'c1', asked_at: 5000, asked_people: '["pe1"]' },
          { id: 'c2', asked_at: null, asked_people: null }]);
      assert.throws(() => db.exec("UPDATE loops SET asked_people = 'pe1' WHERE id='c1'"), /CHECK constraint failed/);
    },
  },
  // Version 16: a task and a part of the plan. Version 17 adds which part a task builds: nothing is linked by itself.
  16: {
    seed(db) {
      db.exec(`
        INSERT INTO projects (id, key, name, created_at) VALUES ('p1', 'N', 'Notch', 1000);
        INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, created_at, updated_at) VALUES ('N-1', 'p1', 1, 'First task', 'triage', 1000, 1000, 1000);
        INSERT INTO plan_items (id, project_id, kind, text, asked_by, slice, rank, created_at) VALUES ('i1', 'p1', 'part', 'See a recipe', 'owner', 1, 1, 1000);
      `);
    },
    check(db) {
      const count = () => db.prepare('SELECT count(*) AS n FROM task_plan_items').get()!.n;
      assert.equal(db.prepare("SELECT title FROM tasks WHERE id='N-1'").get()!.title, 'First task');
      assert.equal(db.prepare("SELECT text FROM plan_items WHERE id='i1'").get()!.text, 'See a recipe');
      assert.equal(count(), 0);
      assert.throws(() => db.exec("INSERT INTO task_plan_items VALUES ('N-9', 'i1')"), /FOREIGN KEY constraint failed/);
      assert.throws(() => db.exec("INSERT INTO task_plan_items VALUES ('N-1', 'i9')"), /FOREIGN KEY constraint failed/);
      db.exec("INSERT INTO task_plan_items VALUES ('N-1', 'i1')");
      assert.equal(count(), 1);
      db.exec("DELETE FROM tasks WHERE id='N-1'");
      assert.equal(count(), 0, 'the link goes with its task');
      db.exec(`INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, created_at, updated_at) VALUES ('N-2', 'p1', 2, 'Second', 'triage', 1000, 1000, 1000);
        INSERT INTO task_plan_items VALUES ('N-2', 'i1'); DELETE FROM plan_items WHERE id='i1'`);
      assert.equal(count(), 0, 'the link goes with its item');
    },
  },
  // Version 17: people made from ready-made jobs. Version 18 gives the QA tester's old ready-made texts their new ones,
  // the job line and the instructions each alone, and leaves an owner's words and every other job as they were.
  17: {
    seed(db) {
      db.exec("INSERT INTO projects (id, key, name, created_at) VALUES ('p1', 'N', 'Notch', 1000)");
      const add = db.prepare("INSERT INTO people (id, project_id, template, name, job_line, instructions) VALUES (?, 'p1', ?, ?, ?, ?)");
      const line = 'Use the app like a person would and report the bugs you find.';
      const full = 'Start the app and use it the way a new person would. Try the main paths and the odd ones. For each problem, open a task that says what you did, what you expected and what happened.';
      add.run('pe1', 'qa-tester', 'Ada', line, full);
      add.run('pe2', 'qa-tester', 'Bo', 'Try the checkout on a small phone.', full);
      add.run('pe3', 'polish-auditor', 'Cy', line, full);
    },
    check(db) {
      const line = 'Read the app the way a person would use it, and report the bugs you find.';
      const full = 'Read the code and the texts of the screens, above all what changed lately. Follow the main paths and the odd ones. For each problem, open a task that says what the person does, what should happen and what happens instead. You cannot start the app, so report only what the code shows.';
      assert.deepEqual(db.prepare('SELECT id, job_line, instructions FROM people ORDER BY id').all().map((r) => ({ ...r })), [
        { id: 'pe1', job_line: line, instructions: full },
        { id: 'pe2', job_line: 'Try the checkout on a small phone.', instructions: full },
        { id: 'pe3', job_line: 'Use the app like a person would and report the bugs you find.',
          instructions: 'Start the app and use it the way a new person would. Try the main paths and the odd ones. For each problem, open a task that says what you did, what you expected and what happened.' },
      ]);
    },
  },
};

const versions = Array.from({ length: LATEST_VERSION }, (_, i) => i + 1);
const fresh = () => new DatabaseSync(':memory:');

test('the migrations are numbered in order', () => {
  assert.deepEqual(MIGRATIONS.map((m) => m.version), versions);
});

test('a fresh database reaches the latest version, with the owner and no password', () => {
  const db = openDb(':memory:');
  assert.equal(userVersion(db), LATEST_VERSION);
  const owner = db.prepare('SELECT id, name, password_hash FROM users').all().map((r) => ({ ...r }));
  assert.deepEqual(owner, [{ id: 'owner', name: 'Owner', password_hash: null }]);
  db.close();
});

test('opening it again changes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-mig-'));
  try {
    const file = join(dir, 'a.db');
    const first = openDb(file);
    const hash = schemaHash(first);
    first.close();
    const again = openDb(file);
    assert.equal(schemaHash(again), hash);
    assert.equal(userVersion(again), LATEST_VERSION);
    assert.equal(again.prepare('SELECT count(*) AS n FROM users').get()!.n, 1);
    again.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the schema of every version is pinned', () => {
  assert.deepEqual(Object.keys(SCHEMA_HASHES).map(Number), versions, 'SCHEMA_HASHES needs one entry for each migration');
  for (const v of versions) {
    const db = fresh();
    migrate(db, v);
    assert.equal(userVersion(db), v);
    assert.equal(schemaHash(db), SCHEMA_HASHES[v], `schema ${v} changed. A released migration is never edited: add a new one. (If this is a new migration, pin its hash.)`);
    db.close();
  }
});

test('every schema before the latest has an upgrade case, and every case upgrades cleanly to the latest', () => {
  for (const v of versions.slice(0, -1)) assert.ok(UPGRADES[v], `add an UPGRADES case for schema ${v}: rows made by it must survive the newer migrations`);
  for (const [key, c] of Object.entries(UPGRADES)) {
    const v = Number(key);
    assert.ok(v >= 1 && v <= LATEST_VERSION, `UPGRADES has a case for schema ${v}, which does not exist`);
    const db = fresh();
    db.exec('PRAGMA foreign_keys = ON');
    migrate(db, v);
    c.seed(db);
    migrate(db);
    assert.equal(userVersion(db), LATEST_VERSION);
    c.check(db);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [], 'foreign keys still hold');
    assert.equal(schemaHash(db), SCHEMA_HASHES[LATEST_VERSION]);
    db.close();
  }
});

test('a migration that fails half way leaves the data at the last complete version', () => {
  const db = fresh();
  migrate(db);
  db.exec("INSERT INTO settings (key, value) VALUES ('kept', 'yes')");
  const broken = { version: LATEST_VERSION + 1, name: 'broken', up: (d: DatabaseSync) => { d.exec('CREATE TABLE half_made (a)'); d.exec('INSERT INTO settings (key, value) VALUES (\'half\', \'yes\')'); throw new Error('simulated'); } };
  (MIGRATIONS as Migration[]).push(broken);
  try {
    assert.throws(() => migrate(db, broken.version), /simulated/);
  } finally { (MIGRATIONS as Migration[]).pop(); }
  assert.equal(userVersion(db), LATEST_VERSION);
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='half_made'").get()!.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM settings WHERE key='half'").get()!.n, 0);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='kept'").get()!.value, 'yes');
  db.close();
});

test('data from a newer VibMngr is refused and left exactly as it was', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-newer-'));
  try {
    const file = join(dir, 'vibmngr.db');
    const db = openDb(file);
    db.exec(`PRAGMA user_version = ${LATEST_VERSION + 5}`);
    db.close();
    assert.throws(() => openDb(file), (e: unknown) => e instanceof NewerDataError && e.found === LATEST_VERSION + 5);
    const check = new DatabaseSync(file);
    assert.equal(userVersion(check), LATEST_VERSION + 5);
    check.close();
    assert.match(NEWER_DATA_WORDS, /newer VibMngr/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the data uses WAL and foreign keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-wal-'));
  try {
    const db = openDb(join(dir, 'a.db'));
    assert.equal(db.prepare('PRAGMA journal_mode').get()!.journal_mode, 'wal');
    assert.equal(db.prepare('PRAGMA foreign_keys').get()!.foreign_keys, 1);
    assert.throws(() => db.exec("INSERT INTO tasks (id, project_id, seq, title, stage_since, created_at, updated_at) VALUES ('X-1','nope',1,'t',0,0,0)"), /FOREIGN KEY/);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('every table of the plan exists', () => {
  const db = openDb(':memory:');
  const have = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name));
  for (const t of ['settings', 'sessions', 'api_tokens', 'changes', 'users', 'prefs', 'machines', 'providers', 'machine_providers', 'projects', 'sensitive_areas', 'loops', 'presets', 'people', 'assign_rules', 'goals', 'ideas', 'tasks', 'task_deps', 'attempts', 'jobs', 'phases', 'events', 'model_runs', 'limit_samples', 'check_runs', 'batches', 'questions', 'feedback', 'lessons'])
    assert.ok(have.has(t), `missing table ${t}`);
  db.close();
});

test('every recorded reason has the code, technical and plain columns and who wrote the plain one', () => {
  const db = openDb(':memory:');
  const cols = (t: string) => new Set((db.prepare('SELECT name FROM pragma_table_info(?)').all(t) as { name: string }[]).map((c) => c.name));
  const sets: Record<string, string[]> = {
    projects: ['red'], loops: ['state_reason'], goals: ['progress'], tasks: ['priority_reason', 'assign_reason'],
    attempts: ['fail'], phases: ['cause'], events: ['text'], questions: ['body'],
  };
  for (const [table, names] of Object.entries(sets))
    for (const x of names) for (const suffix of ['_code', '_tech', '_plain', '_plain_by']) assert.ok(cols(table).has(x + suffix), `${table}.${x}${suffix}`);
  db.close();
});

test('a wait is never written without its cause', () => {
  const db = openDb(':memory:');
  db.exec("INSERT INTO projects (id, key, name, created_at) VALUES ('p','P','P',0)");
  const insert = (phase: string, cause: string | null, plain: string | null) =>
    db.prepare('INSERT INTO phases (id, project_id, phase, cause_code, cause_plain, started_at) VALUES (?,?,?,?,?,0)').run(`ph-${phase}-${cause}-${plain}`, 'p', phase, cause, plain);
  for (const phase of PHASES.filter((p) => p.startsWith('waiting_') || p === 'asleep')) {
    assert.throws(() => insert(phase, null, null), /CHECK/, `${phase} without a cause`);
    assert.throws(() => insert(phase, phase, ''), /CHECK/, `${phase} with an empty plain text`);
    insert(phase, phase, 'A cause in plain words.');
  }
  insert('building', null, null); // a phase that is not a wait needs none
  db.close();
});

test('a task is never ready without checks', () => {
  const db = openDb(':memory:');
  db.exec("INSERT INTO projects (id, key, name, created_at) VALUES ('p','P','P',0)");
  const add = (id: string, stage: string, checks: string) =>
    db.prepare('INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, checks, created_at, updated_at) VALUES (?,?,?,?,?,0,?,0,0)').run(id, 'p', Number(id.slice(2)), 't', stage, checks);
  add('P-1', 'triage', '[]');
  assert.throws(() => add('P-2', 'ready', '[]'), /CHECK/);
  assert.throws(() => add('P-3', 'merged', '[]'), /CHECK/);
  add('P-4', 'ready', '[{"cmd":"npm test","expect":"exit0"}]');
  assert.throws(() => add('P-5', 'ready', 'not json'), /CHECK/);
  db.close();
});

test('only a machine has a runner token', () => {
  const db = openDb(':memory:');
  db.exec("INSERT INTO machines (id, name) VALUES ('m','M')");
  const add = (scope: string, machine: string | null) => db.prepare('INSERT INTO api_tokens (id,name,token_hash,created_at,scope,machine_id) VALUES (?,?,?,0,?,?)').run(`${scope}-${machine}`, 'n', `h-${scope}-${machine}`, scope, machine);
  assert.throws(() => add('runner', null), /CHECK/);
  assert.throws(() => add('read', 'm'), /CHECK/);
  add('runner', 'm'); add('read', null);
  db.close();
});

test('data the code has not seen is copied before it is opened, and only once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-copy-'));
  try {
    const said: string[] = [];
    openData(dir, (t) => said.push(t), 'code-one').close();
    assert.equal(said.length, 0, 'new data needs no copy');
    openData(dir, (t) => said.push(t), 'code-one').close();
    assert.equal(said.length, 0, 'the same code needs none');
    openData(dir, (t) => said.push(t), 'code-two').close();
    assert.equal(said.length, 1);
    assert.match(said[0], /safety copy/);
    const copies = readdirSync(join(dir, UPDATE_COPIES));
    assert.equal(copies.length, 1);
    assert.ok(existsSync(join(dir, UPDATE_COPIES, copies[0])));
    const copy = new DatabaseSync(join(dir, UPDATE_COPIES, copies[0]));
    assert.equal(userVersion(copy), LATEST_VERSION);
    copy.close();
    openData(dir, (t) => said.push(t), 'code-two').close();
    assert.equal(said.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('data from an older schema is copied even when the code was seen before, then upgraded', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-older-'));
  try {
    openData(dir, () => {}, 'code-one').close();
    // Put the data back at schema 0, as an install from before the first release would be.
    const raw = new DatabaseSync(join(dir, 'vibmngr.db'));
    raw.exec('PRAGMA foreign_keys = OFF');
    for (const { name } of raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]) raw.exec(`DROP TABLE "${name}"`);
    raw.exec('PRAGMA user_version = 0');
    raw.close();
    const said: string[] = [];
    const db = openData(dir, (t) => said.push(t), 'code-one');
    assert.equal(said.length, 1);
    assert.equal(userVersion(db), LATEST_VERSION);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a damaged data file is not touched', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-bad-'));
  try {
    writeFileSync(join(dir, 'vibmngr.db'), 'this is not a database, it is a long enough line of text to be refused by sqlite');
    assert.throws(() => openData(dir, () => {}, 'code-one'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
