import type { DatabaseSync } from 'node:sqlite';

// Schema version 1: the whole first data model (docs/ARCHITECTURE.md section 3). FROZEN: never edit this file once a
// release has opened data with it. A change to the data is a new numbered migration.
//
// Conventions: times are INTEGER epoch milliseconds, ids are TEXT, JSON is TEXT that must be valid JSON.
// "(tp)" in the plan means one recorded text in both wordings: <x>_code, <x>_tech, <x>_plain, <x>_plain_by.

/** A required JSON column. */
const json = (name: string, fallback: string) => `${name} TEXT NOT NULL DEFAULT '${fallback}' CHECK (json_valid(${name}))`;
/** An optional JSON column. */
const jsonOpt = (name: string) => `${name} TEXT CHECK (${name} IS NULL OR json_valid(${name}))`;
/** The four columns of one text recorded in both wordings. `plain_by` says who wrote the plain text. */
const tp = (x: string) =>
  `${x}_code TEXT, ${x}_tech TEXT, ${x}_plain TEXT, ${x}_plain_by TEXT CHECK (${x}_plain_by IS NULL OR ${x}_plain_by IN ('template','model','fallback'))`;
/** A closed list of words for a column. */
const oneOf = (name: string, words: string[]) => `CHECK (${name} IN (${words.map((w) => `'${w}'`).join(',')}))`;

export const OUTCOMES = ['merged', 'checks_failed', 'review_blocked', 'guard_blocked', 'conflict', 'needs_you', 'stopped', 'lost', 'limit', 'env_failed', 'requeued_red'];
export const PHASES = ['waiting_start', 'building', 'waiting_tests', 'tests', 'waiting_review', 'review', 'merging', 'waiting_red', 'waiting_slot', 'waiting_overlap', 'waiting_limit', 'waiting_deps', 'asleep', 'held'];
const STAGES = ['triage', 'ready', 'building', 'tests', 'review', 'merging', 'merged', 'held', 'dropped'];

export const SQL = `
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  password_hash TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX idx_sessions_expires ON sessions(expires_at);

CREATE TABLE prefs (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (user_id, key)
) WITHOUT ROWID;

CREATE TABLE machines (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  cores INTEGER,
  mem_mb INTEGER,
  ${json('labels', '[]')},
  engineer_slots INTEGER NOT NULL DEFAULT 1 CHECK (engineer_slots >= 0),
  test_slots INTEGER NOT NULL DEFAULT 1 CHECK (test_slots >= 0),
  state TEXT NOT NULL DEFAULT 'offline' ${oneOf('state', ['ready', 'running', 'asleep', 'offline'])},
  last_seen_at INTEGER,
  version TEXT,
  os TEXT
);

CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_used INTEGER,
  scope TEXT NOT NULL DEFAULT 'read' ${oneOf('scope', ['read', 'operate', 'full', 'runner'])},
  machine_id TEXT REFERENCES machines(id) ON DELETE CASCADE,
  CHECK ((scope = 'runner') = (machine_id IS NOT NULL))
);
CREATE INDEX idx_api_tokens_machine ON api_tokens(machine_id);

CREATE TABLE changes (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  via TEXT NOT NULL,
  table_name TEXT NOT NULL,
  row_id TEXT NOT NULL,
  before TEXT CHECK (before IS NULL OR json_valid(before)),
  after TEXT CHECK (after IS NULL OR json_valid(after)),
  undone_by TEXT REFERENCES changes(id)
);
CREATE INDEX idx_changes_row ON changes(table_name, row_id, at);
CREATE INDEX idx_changes_at ON changes(at);

CREATE TABLE providers (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL ${oneOf('kind', ['claude-code', 'codex-cli', 'gemini-cli', 'opencode', 'openai-compat'])},
  name TEXT NOT NULL,
  base_url TEXT,
  ${json('models', '[]')},
  reports_limits INTEGER NOT NULL DEFAULT 0 CHECK (reports_limits IN (0,1)),
  created_at INTEGER NOT NULL
);

CREATE TABLE machine_providers (
  machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  ok INTEGER NOT NULL DEFAULT 0 CHECK (ok IN (0,1)),
  checked_at INTEGER,
  note_tech TEXT,
  note_plain TEXT,
  PRIMARY KEY (machine_id, provider_id)
) WITHOUT ROWID;

CREATE TABLE presets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  line TEXT NOT NULL DEFAULT '',
  ${json('people', '[]')},
  ${json('defaults', '{}')},
  builtin INTEGER NOT NULL DEFAULT 0 CHECK (builtin IN (0,1))
);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  repo_url TEXT,
  main_branch TEXT NOT NULL DEFAULT 'main',
  release_branch TEXT,
  machine_id TEXT REFERENCES machines(id),
  stage TEXT NOT NULL DEFAULT 'development' ${oneOf('stage', ['prototype', 'development', 'maintained'])},
  ${json('check_config', '{}')},
  ${json('owner_only_paths', '[]')},
  ${json('deploy', '{}')},
  red_since INTEGER,
  ${tp('red')},
  setup_state TEXT NOT NULL DEFAULT 'setting_up' ${oneOf('setup_state', ['setting_up', 'ready'])},
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_projects_machine ON projects(machine_id);

CREATE TABLE sensitive_areas (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  ${json('globs', '[]')},
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_sensitive_areas_project ON sensitive_areas(project_id, sort);

CREATE TABLE loops (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  state TEXT NOT NULL DEFAULT 'setting_up' ${oneOf('state', ['running', 'stopping', 'stopped', 'setting_up'])},
  preset_id TEXT REFERENCES presets(id),
  goal TEXT NOT NULL DEFAULT 'steady' ${oneOf('goal', ['fast', 'steady'])},
  finish_by INTEGER,
  week_share INTEGER NOT NULL DEFAULT 50 CHECK (week_share BETWEEN 0 AND 100),
  engineers_max INTEGER NOT NULL DEFAULT 2 CHECK (engineers_max >= 0),
  batch_merges INTEGER NOT NULL DEFAULT 5 CHECK (batch_merges >= 1),
  batch_age_s INTEGER NOT NULL DEFAULT 21600 CHECK (batch_age_s >= 1),
  max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts >= 1),
  ${tp('state_reason')}
);

CREATE TABLE people (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  template TEXT NOT NULL,
  name TEXT NOT NULL,
  job_line TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  may TEXT NOT NULL DEFAULT 'read' ${oneOf('may', ['read', 'tasks', 'code'])},
  runs TEXT NOT NULL DEFAULT 'always' ${oneOf('runs', ['always', 'every_change', 'every_n_merges', 'daily', 'on_ask', 'queue_low', 'ideas_low', 'every_minutes'])},
  runs_arg INTEGER,
  provider_id TEXT REFERENCES providers(id),
  model_tier TEXT NOT NULL DEFAULT 'standard' ${oneOf('model_tier', ['small', 'standard', 'strong'])},
  model_id TEXT,
  effort TEXT NOT NULL DEFAULT 'medium' ${oneOf('effort', ['low', 'medium', 'high', 'max'])},
  spend_share INTEGER NOT NULL DEFAULT 0 CHECK (spend_share BETWEEN 0 AND 100),
  count INTEGER NOT NULL DEFAULT 1 CHECK (count >= 1),
  working INTEGER NOT NULL DEFAULT 1 CHECK (working IN (0,1)),
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_people_project ON people(project_id, sort);

CREATE TABLE assign_rules (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  sort INTEGER NOT NULL DEFAULT 0,
  ${json('match', '{}')},
  person_id TEXT REFERENCES people(id) ON DELETE SET NULL,
  tier TEXT ${oneOf('tier', ['small', 'standard', 'strong'])},
  then_person_id TEXT REFERENCES people(id) ON DELETE SET NULL,
  label_tech TEXT NOT NULL DEFAULT '',
  label_plain TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_assign_rules_project ON assign_rules(project_id, sort);

CREATE TABLE goals (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  rank INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  ${tp('progress')},
  state TEXT NOT NULL DEFAULT 'open' ${oneOf('state', ['open', 'done', 'dropped'])},
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_goals_project ON goals(project_id, rank);

CREATE TABLE ideas (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'new' ${oneOf('state', ['new', 'shaping', 'shaped', 'dropped'])},
  ${json('task_ids', '[]')},
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_ideas_project ON ideas(project_id, state, created_at);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  seq INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'feature' ${oneOf('kind', ['feature', 'fix', 'repair', 'test', 'audit', 'docs', 'chore'])},
  source TEXT NOT NULL DEFAULT 'owner' ${oneOf('source', ['idea', 'owner', 'pm', 'tester', 'auditor', 'batch', 'review'])},
  source_ref TEXT,
  goal_id TEXT REFERENCES goals(id) ON DELETE SET NULL,
  parent_id TEXT REFERENCES tasks(id),
  stage TEXT NOT NULL DEFAULT 'triage' ${oneOf('stage', STAGES)},
  stage_since INTEGER NOT NULL,
  size TEXT ${oneOf('size', ['S', 'M', 'L'])},
  severity TEXT ${oneOf('severity', ['critical', 'high', 'medium', 'low'])},
  priority TEXT NOT NULL DEFAULT 'medium' ${oneOf('priority', ['critical', 'high', 'medium', 'low'])},
  ${tp('priority_reason')},
  queue_pin INTEGER NOT NULL DEFAULT 0,
  risk TEXT ${oneOf('risk', ['low', 'medium', 'high'])},
  ${json('risk_reasons', '[]')},
  assignee_person_id TEXT REFERENCES people(id) ON DELETE SET NULL,
  assignee_owner INTEGER NOT NULL DEFAULT 0 CHECK (assignee_owner IN (0,1)),
  assign_mode TEXT NOT NULL DEFAULT 'auto' ${oneOf('assign_mode', ['auto', 'manual'])},
  ${tp('assign_reason')},
  model_tier TEXT ${oneOf('model_tier', ['small', 'standard', 'strong'])},
  effort TEXT ${oneOf('effort', ['low', 'medium', 'high', 'max'])},
  ${json('checks', '[]')},
  ${json('files', '[]')},
  allow_test_edits INTEGER NOT NULL DEFAULT 0 CHECK (allow_test_edits IN (0,1)),
  parallel TEXT NOT NULL DEFAULT 'none' ${oneOf('parallel', ['none', 'race', 'split'])},
  solo INTEGER NOT NULL DEFAULT 0 CHECK (solo IN (0,1)),
  attempts_count INTEGER NOT NULL DEFAULT 0,
  hint TEXT,
  merged_at INTEGER,
  merged_sha TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (project_id, seq),
  -- A task is never ready without the checks that say it is done.
  CHECK (stage IN ('triage','held','dropped') OR json_array_length(checks) > 0)
);
CREATE INDEX idx_tasks_project_stage ON tasks(project_id, stage);
CREATE INDEX idx_tasks_merged ON tasks(project_id, merged_at);
CREATE INDEX idx_tasks_parent ON tasks(parent_id);
CREATE INDEX idx_tasks_goal ON tasks(goal_id);

CREATE TABLE task_deps (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  dep_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, dep_id),
  CHECK (task_id <> dep_id)
) WITHOUT ROWID;
CREATE INDEX idx_task_deps_dep ON task_deps(dep_id);

CREATE TABLE attempts (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  n INTEGER NOT NULL,
  machine_id TEXT REFERENCES machines(id),
  person_id TEXT REFERENCES people(id) ON DELETE SET NULL,
  provider_id TEXT REFERENCES providers(id),
  model_id TEXT,
  tier TEXT ${oneOf('tier', ['small', 'standard', 'strong'])},
  branch TEXT,
  base_sha TEXT,
  head_sha TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  outcome TEXT ${oneOf('outcome', OUTCOMES)},
  ${tp('fail')},
  counted INTEGER NOT NULL DEFAULT 0 CHECK (counted IN (0,1)),
  ${json('files_changed', '[]')},
  ${jsonOpt('review_verdict')},
  UNIQUE (task_id, n)
);
CREATE INDEX idx_attempts_outcome ON attempts(outcome, ended_at);
CREATE INDEX idx_attempts_started ON attempts(started_at);

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL ${oneOf('kind', ['build', 'checks', 'review', 'merge', 'batch', 'deploy', 'role', 'plain'])},
  task_id TEXT REFERENCES tasks(id),
  attempt_id TEXT REFERENCES attempts(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  machine_id TEXT REFERENCES machines(id),
  priority INTEGER NOT NULL DEFAULT 0,
  ${json('payload', '{}')},
  state TEXT NOT NULL DEFAULT 'queued' ${oneOf('state', ['queued', 'leased', 'done', 'failed', 'lost'])},
  lease_until INTEGER,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER,
  ${jsonOpt('result')}
);
CREATE INDEX idx_jobs_claim ON jobs(state, machine_id, kind, priority);
CREATE INDEX idx_jobs_lease ON jobs(state, lease_until);
CREATE INDEX idx_jobs_project ON jobs(project_id, created_at);
CREATE INDEX idx_jobs_task ON jobs(task_id);

CREATE TABLE phases (
  id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES tasks(id),
  attempt_id TEXT REFERENCES attempts(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  phase TEXT NOT NULL ${oneOf('phase', PHASES)},
  ${tp('cause')},
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  -- Every wait has a cause: a waiting phase, or a sleeping machine, is never written without one.
  CHECK ((phase NOT LIKE 'waiting\\_%' ESCAPE '\\' AND phase <> 'asleep')
         OR (cause_code IS NOT NULL AND cause_plain IS NOT NULL AND cause_plain <> ''))
);
CREATE INDEX idx_phases_task ON phases(task_id, started_at);
CREATE INDEX idx_phases_project ON phases(project_id, started_at);
CREATE INDEX idx_phases_open ON phases(ended_at) WHERE ended_at IS NULL;

CREATE TABLE events (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  project_id TEXT REFERENCES projects(id),
  task_id TEXT REFERENCES tasks(id),
  actor_kind TEXT NOT NULL ${oneOf('actor_kind', ['person', 'owner', 'system', 'runner'])},
  actor_id TEXT,
  kind TEXT NOT NULL ${oneOf('kind', ['assigned', 'moved', 'priority', 'merged', 'reverted', 'red', 'green', 'escalated', 'split', 'question'])},
  ${tp('text')},
  ${json('data', '{}')}
);
CREATE INDEX idx_events_project ON events(project_id, at);
CREATE INDEX idx_events_task ON events(task_id, at);

CREATE TABLE model_runs (
  id TEXT PRIMARY KEY,
  job_id TEXT REFERENCES jobs(id),
  attempt_id TEXT REFERENCES attempts(id),
  task_id TEXT REFERENCES tasks(id),
  project_id TEXT REFERENCES projects(id),
  person_id TEXT REFERENCES people(id) ON DELETE SET NULL,
  role TEXT NOT NULL,
  provider_id TEXT REFERENCES providers(id),
  model_id TEXT,
  effort TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  cost_usd REAL,
  cost_estimated INTEGER NOT NULL DEFAULT 0 CHECK (cost_estimated IN (0,1)),
  tokens_in INTEGER,
  tokens_out INTEGER,
  tokens_cache INTEGER,
  state TEXT NOT NULL DEFAULT 'ok' ${oneOf('state', ['ok', 'error', 'limit', 'timeout', 'budget', 'aborted', 'env_failed'])}
);
CREATE INDEX idx_model_runs_project ON model_runs(project_id, started_at);
CREATE INDEX idx_model_runs_attempt ON model_runs(attempt_id);
CREATE INDEX idx_model_runs_person ON model_runs(person_id);

CREATE TABLE limit_samples (
  provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  "window" TEXT NOT NULL ${oneOf('"window"', ['five_hour', 'week'])},
  used_pct REAL NOT NULL,
  resets_at INTEGER,
  at INTEGER NOT NULL
);
CREATE INDEX idx_limit_samples ON limit_samples(provider_id, "window", at);

CREATE TABLE batches (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  sha TEXT NOT NULL,
  from_sha TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  result TEXT ${oneOf('result', ['green', 'red'])},
  ${json('failures', '[]')},
  culprit_task_id TEXT REFERENCES tasks(id),
  revert_sha TEXT
);
CREATE INDEX idx_batches_project ON batches(project_id, started_at);

CREATE TABLE check_runs (
  id TEXT PRIMARY KEY,
  job_id TEXT REFERENCES jobs(id),
  attempt_id TEXT REFERENCES attempts(id),
  batch_id TEXT REFERENCES batches(id),
  layer TEXT NOT NULL ${oneOf('layer', ['static', 'own', 'affected', 'full'])},
  cmd TEXT NOT NULL,
  tree_sha TEXT,
  exit INTEGER,
  ok INTEGER NOT NULL DEFAULT 0 CHECK (ok IN (0,1)),
  cached INTEGER NOT NULL DEFAULT 0 CHECK (cached IN (0,1)),
  flaky INTEGER NOT NULL DEFAULT 0 CHECK (flaky IN (0,1)),
  queued_ms INTEGER,
  duration_ms INTEGER,
  log_ref TEXT
);
CREATE INDEX idx_check_runs_attempt ON check_runs(attempt_id);
CREATE INDEX idx_check_runs_batch ON check_runs(batch_id);
CREATE INDEX idx_check_runs_cmd ON check_runs(cmd, tree_sha);

CREATE TABLE questions (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  task_id TEXT REFERENCES tasks(id),
  kind TEXT NOT NULL ${oneOf('kind', ['question', 'out_of_reach', 'limit', 'decision'])},
  blocks_text TEXT,
  ${tp('body')},
  ${json('choices', '[]')},
  state TEXT NOT NULL DEFAULT 'open' ${oneOf('state', ['open', 'answered', 'dismissed'])},
  answer TEXT,
  answered_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_questions_open ON questions(state, project_id);

CREATE TABLE feedback (
  id TEXT PRIMARY KEY,
  polarity TEXT NOT NULL ${oneOf('polarity', ['good', 'bad'])},
  about TEXT NOT NULL ${oneOf('about', ['last_change', 'task', 'screen'])},
  task_id TEXT REFERENCES tasks(id),
  ${jsonOpt('screen_ref')},
  text TEXT NOT NULL DEFAULT '',
  outcome TEXT ${oneOf('outcome', ['lesson', 'task', 'rule'])},
  outcome_ref TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_feedback_created ON feedback(created_at);

CREATE TABLE lessons (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  source TEXT NOT NULL ${oneOf('source', ['feedback', 'learned', 'review'])},
  source_ref TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  used INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_lessons_project ON lessons(project_id, active);
`;

export function up(db: DatabaseSync): void {
  db.exec(SQL);
  // The one owner of an installation. The password is set later by `npm run set-password`.
  db.prepare('INSERT INTO users (id, name, password_hash, created_at) VALUES (?,?,?,?)').run('owner', 'Owner', null, Date.now());
}
