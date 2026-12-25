# Architecture and build plan

From the architecture review of 2026-12-20 (Opus, read-only). Paths under `/home/graveklar/Work/kaiju-planner` and
`/home/graveklar/Work/notch-suite/loop` name what is lifted or ported. `design/screens.md` is the spec it cites as SPEC.md.

## 1. Verdict on the decision
- **Right.** The planner's data is shaped around entities, approvals and labels (`entities.approved/prov/flags`, `/home/graveklar/Work/kaiju-planner/server/db.ts:195-209`). Its infrastructure is small and can be lifted cleanly (`auth.ts` 172 lines, `backup.ts` 60, `db.ts` open/copy logic, `ct/`, `deploy/`).
- **Biggest risk: building the screens before the runner matches the bash engine.** About 5,200 lines of the engine are learned edge cases. Examples: the deploy verdict misread 22 times (`notch-suite/loop/deploy.sh` header); six lanes queued on a red main line (`oracle.sh` header). Port behaviour by porting its tests (`loop/tests/*-test.*`), not by rereading the scripts.
- **Smaller risk:** `tokenMay` is a list of planner route regexes (`auth.ts:130-142`). Rewrite it for the new routes rather than copying it. Two engine-related corrections: switch SQLite from `journal_mode=DELETE` (`db.ts:193`) to WAL, because runners write while the live stream reads (safe, since copies use `VACUUM INTO`, `daily-copies.ts:90`). And one spec rule conflicts with "no approval gates": the Maintained column says "yours" for high-risk merges (SPEC.md:164-166). That is Open question 1.

## 2. System shape
**Processes**
1. **`vibmngr-server`** (`node server/index.ts`, systemd, port 3210):
   - Hono API, the built web app, SQLite.
   - The engine brain: the task state machine, picking, risk, pace and assignment, all as pure functions in `shared/` called from `server/engine/`.
   - It never runs agent tools or repository code.
2. **`vibmngr-runner`** (`node runner/index.ts`, one per machine, own unix user):
   - Executes jobs: build, checks, review, merge, batch, deploy, role run.
   - Holds the git clones, the worktrees and the provider logins.
   - It also runs on the server's own host as a separate process, so there is one code path.
3. **Web app**: React PWA served by the server.

**Recommendation: jobs, decided by the server.** The server turns each task step into a job. A runner claims a job, does it and reports back; the server's state machine creates the next job. So the maker, the checks and the reviewer are separate jobs by construction, and the board is read straight from the database.

**Alternative that lost:** port `run.sh` whole, with the runner deciding everything and pushing board snapshots (what `kaiju-planner-board/shared/teamBoard.ts` receives today). It lost because the decisions would live in two places and the board would always be one push behind.

**Protocol**: HTTPS and JSON, the runner always calls the server, never the other way. This works behind NAT and on a sleeping laptop.
- Calls:
  - `POST /api/runner/hello`: machine facts, versions, providers it can use, attempts in flight.
  - `POST /api/runner/heartbeat` every 15 s: extends leases, returns commands (stop job X, pause, update).
  - `POST /api/runner/claim` with free engineer slots and free test slots: returns a job and a lease.
  - `POST /api/runner/worktrees`: the runner lists the worktrees it kept; the server answers which belong to attempts that are over (a task stopped or dropped while its change waited), and the runner clears them, keeping the commits under `refs/attempts`. It may also say which it cannot remove.
  - `POST /api/runner/jobs/:id/events`: batched; each event has a uuid, so a replay changes nothing.
  - `PUT /api/runner/jobs/:id/log?offset=`: appends log text.
  - `POST /api/runner/jobs/:id/finish`: a second finish is ignored.
- **A finished change is kept** when its review does not decide: a usage limit, a failed run or a lost lease. Only a refusal throws the change away. The task stays in review, its attempt stays open and the same commit is queued again. It waits for the reset, or goes at once when the Reviewer is moved to another provider. After a failed run or a lost lease it goes again after a rest, up to `ENV_FAILED_CAP` (3) times. Hours spent waiting for a limit do not make a task "stuck". (Built as V-676; the build loop's note called it V-641.)
- **Auth**:
  - "Add a machine" makes a one-time join code (10 minutes). The install line is `curl -fsSL https://<server>/install-runner.sh | VIBMNGR_JOIN_CODE=CODE VIBMNGR_SERVER=https://<server> bash`. The code travels in the environment, so the process list never shows it.
  - The runner trades the code for a machine token `vmr_…`, stored hashed in the existing `api_tokens` table with a new scope `runner`.
  - `tokenMay('runner', …)` allows only `/api/runner/*`.
  - The existing rule that tokens need HTTPS unless on a private address is kept (`app.ts:282`).
- **Offline or asleep**:
  - A lease expires after 120 s without a heartbeat. The attempt ends as `lost`, is not counted, and is recorded as an "asleep" phase with the cause "This laptop has not answered since 01:22". The exception is the tests and the merge: a lease that expires there keeps the attempt open, the task stays in its stage, and only that step runs again after a rest. The review, the tests and the merge share one cap (`ENV_FAILED_CAP`), and a runner that is closing uses none of it (V-658).
  - Projects are pinned to one machine, so their tasks wait with that cause and do not move elsewhere.
  - On waking, the runner's `hello` lists what it was doing. The server answers resume (only checks and merge jobs, which are idempotent) or discard. A discarded attempt's commits are kept under `refs/attempts/<task>/<time>` for 14 days (ported from `run.sh` header).
  - While the server is unreachable, the runner finishes its current jobs, spools events to `$RUNNER_HOME/spool/*.jsonl`, claims nothing new, and replays the spool in order.

**Git**, on the runner, under `$RUNNER_HOME` (default `/var/lib/vibmngr-runner`):
- `repos/<project>/`: one clone per project.
- `worktrees/<project>/<task>-a<n>/` on branch `loop/<task>-a<n>`.
- `cache/pass/`: the pass cache.

Merges to the main line happen only on the project's pinned machine, under a local lock. That removes the need for a distributed merge lock.

**Secrets**
- Claude Code uses its own login on the runner machine (`claude login` as the runner user). The adapter only checks that it works.
- *Unverified*: a long-lived `claude setup-token` value pasted in the web UI could replace that login.
- API keys for OpenAI-compatible endpoints are entered in the web UI and stored in `data/secrets.json` (mode 0600). They are not in SQLite, so database copies, exports and backups never hold them. A key reaches a runner only inside a claim response for a job that uses that provider, is passed to the adapter as an environment variable, and is never logged.

## 3. Data model
Conventions:
- Times are INTEGER epoch ms, so statistics are plain arithmetic.
- ids are TEXT. JSON columns are TEXT.
- Numbered migrations under `PRAGMA user_version`, with a test that migrates every earlier schema (AGENTS.md rule).

**Plain and technical text (owner requirement).** Every recorded failure, reason, status and assignment is stored as three columns: `<x>_code`, `<x>_tech` and `<x>_plain`, plus `plain_by` (`template|model|fallback`).
- `_code` is an enum with parameters (for example `checks_failed{cmd,exit}`).
- `_plain` is first filled at once from `shared/words.ts` templates keyed by code. This is deterministic, so a plain text always exists.
- For free text (agent output, check output), a `plain` job on the cheap tier rewrites `_plain` afterwards and sets `plain_by='model'`.
- If that job fails, the template text stays and `plain_by='fallback'`.
- In this section, "(tp)" after a column means it has this full set.

**Tables lifted:**
- `settings(key, value)`.
- `sessions(token_hash, expires_at, user_id)`.
- `api_tokens(+scope, +machine_id)`.
- `changes(id, at, actor, via, table_name, row_id, before json, after json, undone_by)`. This is the planner's `history`, reused as the undo log.

**New tables, columns as name type: meaning:**
- `users(id, name, password_hash, created_at)`. One row today; lets settings belong to a user (Open question 2).
- `prefs(user_id, key, value)`. `mode` (`simple|advanced`) and other per-user settings. Appearance stays per device in localStorage.
- `machines(id, name, cores int, mem_mb int, labels json ["screen"], engineer_slots int, test_slots int default 1, state ready|running|asleep|offline, last_seen_at, version, os)`.
- `providers(id, kind claude-code|codex-cli|gemini-cli|opencode|openai-compat, name, base_url, models json [{id,tier small|standard|strong,label}], reports_limits int, created_at)`.
- `machine_providers(machine_id, provider_id, ok int, checked_at, note_tech, note_plain)`. Feeds "connected".
- `projects(id, key text 'N', name, repo_url, main_branch, release_branch, machine_id, stage prototype|development|maintained, check_config json {static[], full[], affects[{paths,cmd}], timeout_s, suite_cmd}, owner_only_paths json, protected_paths json [globs], test_paths json [globs], append_only_paths json [globs], deploy json, red_since, red (tp), setup_state setting_up|ready, created_at)`.
- `sensitive_areas(id, project_id, name, globs json, sort)`. The editable chips.
- `loops(project_id PK, state running|stopping|stopped|setting_up, preset_id, goal fast|steady, finish_by, week_share int, engineers_max int, batch_merges int 5, batch_age_s int 21600, max_attempts int 3, state_reason (tp))`.
- `presets(id, name, line, people json [{template,count}], defaults json, builtin int)`. Built-ins are seeded from `shared/presets.ts`.
- `people(id, project_id, template, name, job_line, instructions, may read|tasks|code, runs always|every_change|every_n_merges|daily|on_ask|queue_low|ideas_low|every_minutes, runs_arg int, provider_id, model_tier, model_id, effort, spend_share int, count int, working int, sort)`.
- `assign_rules(id, project_id, sort, match json {area?, kind?, failed_min?, size?, words?}, person_id, tier, then_person_id, label_tech, label_plain)`.
- `goals(id, project_id null=all, rank, title, progress (tp), state, created_at)`.
- `ideas(id, project_id, text, state new|shaping|shaped|dropped, task_ids json, created_at)`.
- `tasks`. Lifecycle and description:
  - `id 'N-154', project_id, seq, title, body`.
  - `kind feature|fix|repair|test|audit|docs|chore`.
  - `source idea|owner|pm|tester|auditor|batch|review, source_ref, goal_id, parent_id`.
  - `stage triage|ready|building|tests|review|merging|merged|held|dropped, stage_since`.
  - `size S|M|L`; `severity critical|high|medium|low|null`: how bad, set by whoever found it.
  - `priority critical|high|medium|low, priority_reason (tp)`: the order it is done in, set by the PM or lead.
  - `queue_pin int`: set by "Move to top".
- `tasks`, continued. Risk, assignment and checks:
  - `risk low|medium|high, risk_reasons json`.
  - `assignee_person_id, assignee_owner int, assign_mode auto|manual, assign_reason (tp)`.
  - `model_tier, effort`.
  - `checks json [{cmd, expect exit0|contains:…}]`: never empty once ready.
  - `files json [globs]`, `allow_paths json [globs]`, `owner_allow_paths json [globs]` (only the owner sets it), `allow_test_edits int`, `parallel none|race|split`, `solo int`: set after a merge conflict.
  - `attempts_count, hint, merged_at, merged_sha, created_at, updated_at`.
- `task_deps(task_id, dep_id)`.
- `attempts(id, task_id, n, machine_id, person_id, provider_id, model_id, tier, branch, base_sha, head_sha, started_at, ended_at, outcome merged|checks_failed|review_blocked|guard_blocked|conflict|needs_you|stopped|lost|limit|env_failed|requeued_red, fail (tp), counted int, files_changed json, review_verdict json)`.
- `jobs(id, kind build|checks|review|merge|batch|deploy|role|plain, task_id, attempt_id, project_id, machine_id, priority int, payload json, state queued|leased|done|failed|lost, lease_until, created_at, started_at, ended_at, result json)`.
- `phases(id, task_id, attempt_id, project_id, phase waiting_start|building|waiting_tests|tests|waiting_review|review|merging|waiting_red|waiting_slot|waiting_overlap|waiting_limit|waiting_deps|asleep|held, cause (tp), started_at, ended_at)`. The run records. Rule enforced by a test: no row in a `waiting_*` phase without a cause.
- `events(id, at, project_id, task_id, actor_kind person|owner|system|runner, actor_id, kind assigned|moved|priority|merged|reverted|red|green|escalated|split|question, text (tp), data json)`. Feeds "Team's moves".
- `model_runs(id, job_id, attempt_id, task_id, project_id, person_id, role, provider_id, model_id, effort, started_at, ended_at, cost_usd real, cost_estimated int, tokens_in, tokens_out, tokens_cache, state ok|error|limit|timeout|budget|aborted|env_failed)`.
- `limit_samples(provider_id, window five_hour|week, used_pct real, resets_at, at)`. Feeds the top-bar meters and the pace.
- `check_runs(id, job_id, attempt_id, batch_id, layer static|own|affected|full, cmd, tree_sha, exit int, ok int, cached int, flaky int, queued_ms, duration_ms, log_ref)`.
- `batches(id, project_id, sha, from_sha, started_at, ended_at, result green|red, failures json, culprit_task_id, revert_sha)`.
- `questions(id, project_id, task_id, kind question|out_of_reach|limit|decision, blocks_text, body (tp), choices json [{label, action, primary}], state open|answered|dismissed, answer, answered_at)`.
- `plan_items(id, project_id, kind part|promise|not_included, text, asked_by owner|ai, slice int (required for a part, empty for not_included), state open|done|dropped, drop_suggested, rank, created_at)` (schema 12). Parts are the slices of the plan, promises are what the whole app must do, and not_included is what it does not. Only the owner drops an item or changes its text; the engine can only suggest a drop (`drop_suggested`), and the owner's "no" is `keep`.
- `feedback(id, polarity good|bad, about last_change|task|screen, task_id, screen_ref json {screen, element, label}, text, outcome lesson|task|rule, outcome_ref, created_at)`.
- `lessons(id, project_id, text, source feedback|learned|review, source_ref, active int, used int)`. Replaces `progress.md` `LEARNED:` lines; active lessons go into prompts.

Logs are files under `data/logs/<job>/`, not in the database.

**What the Insights screen is computed from:**

| Insights figure | Computed from |
|---|---|
| Merged | `tasks.merged_at` per project, since the date |
| Attempts that ended in a merge | `attempts.outcome='merged'` / `attempts.counted=1` |
| Cost per merged task | Σ`model_runs.cost_usd` / merged count |
| Spent on work that did not merge | `model_runs` joined to attempts whose task has no `merged_at` |
| Where does the time go | Σ`phases` duration by phase, with "asleep" shown or left out (the heading's note) |
| Merged each day | `tasks.merged_at` grouped by day |
| Why attempts fail | `attempts.fail_code`, plus `requeued_red` for "the main line was red" |
| Who spends the money | `model_runs` by `people.template` |
| The finding box | rules over `phases` (model-work share, `waiting_tests` share and median `check_runs.duration_ms`); "Try two test runs at once" sets `machines.test_slots += 1` |
| Week / 5-hour meters | latest `limit_samples` |

## 4. Provider adapter interface (`runner/adapters/types.ts`)
```ts
type Tier = 'small'|'standard'|'strong';
interface RoleRun {
  runId: string; cwd: string; system: string; prompt: string;
  model: string;                        // provider-native id, resolved by the core from tier
  effort: 'low'|'medium'|'high'|'max';
  access: { mode: 'read'|'write'; writable: string[]; tools: ('read'|'edit'|'shell'|'web')[]; network: boolean };
  budget: { maxUsd?: number; maxTokens?: number; maxSeconds: number };
  output?: { schema: object };          // JSON Schema for structured results (verdicts, PM tasks)
  env: Record<string,string>;           // secrets, injected by the runner
  spawn: Spawner;                       // runner-supplied; applies the sandbox
  signal: AbortSignal; log: (chunk: string) => void;
}
interface RoleResult {
  state: 'ok'|'error'|'limit'|'timeout'|'budget'|'aborted'|'env_failed';
  text: string; structured?: unknown;
  usage: { tokensIn: number; tokensOut: number; tokensCache?: number; costUsd?: number; costEstimated: boolean };
  limit?: { window: 'five_hour'|'week'|'rate'|'quota'; resetsAt?: number; tech: string };
  limitsSeen: { window: 'five_hour'|'week'; usedPct: number; resetsAt?: number }[];
  durationMs: number; exitCode?: number;
}
interface ProviderAdapter {
  kind: string;
  capabilities: { edits: boolean; shell: boolean; structured: boolean; reportsCost: boolean; reportsLimits: boolean };
  models(): ModelInfo[];                 // with tier
  check(env): Promise<{ ok: boolean; tech: string; plain: string }>;
  run(r: RoleRun): Promise<RoleResult>;
}
```
- **OpenAI-compatible endpoints** declare `edits:false`. The core then gives them only read roles with structured output (PM triage, reviewer, auditors, the plain-words writer, instruction writer); the core puts the diff and files in the prompt. To write code with a non-Claude model, use an agent CLI adapter (OpenCode or Codex can be pointed at OpenAI-compatible addresses; *unverified per version*). **Do not build an in-house agent loop.**
- **Claude Code details that must stay inside `claude-code.ts`:**
  - `--permission-mode dontAsk`, the `--settings` file and the tool allow-lists (`run.sh:171-173`).
  - Parsing `stream-json`: `total_cost_usd` and `rate_limit_event` utilization and `resetsAt` (`usage.py:62-90`).
  - `--setting-sources user` and `--strict-mcp-config`.
  - `--max-budget-usd`, the `--effort` flag, and the names haiku/sonnet/opus.
  - The `NEEDS-HUMAN:` convention, which becomes a structured field `needs_you` in the output schema.
- **What the core sees:** tiers, effort, access, budget and `RoleResult` only. Sandboxing (bubblewrap) belongs to the runner's `Spawner`, not the adapter. On macOS and Windows the Spawner is a pass-through and the adapter's own permissions are the only limit; the UI says so.

## 5. Runner design
**Task state machine.** Pure function `shared/flow.ts: next(task, attempt, event, policy) → {stage, jobs[], phases[], events[]}`. Every transition writes `phases` and `events` and a `changes` row.

| From → to | Trigger | Recorded |
|---|---|---|
| (new) → triage | owner, idea Shape, tester or auditor finding, batch failure | `events.question/assigned` |
| triage → ready / dropped / held | PM role job (structured output); server checks that checks, files and size are present | size, risk, checks, priority reason |
| ready → building | claim: pick, overlap, pace and slot all pass | attempt, assignment reason, `waiting_*` phase closed |
| building → tests | build job ok with new commits | `model_runs`, `files_changed` |
| building → held | `needs_you` in the output | question |
| tests: guard → checks | runner checks job (sits in the test queue) | `check_runs` |
| tests → review | all layers pass | (Prototype skips review) |
| tests / review → ready | fail; `attempts_count++` | `fail_code`, `last-failure` text kept for the next prompt |
| review → merging | verdict pass; follow-ups become new triage tasks | verdict |
| merging → merged | merge job: rebase; checks run again if the main line moved over nearby files; fast-forward; push | `merged_sha` |
| merging → ready | conflict; task set to `solo=1` | `conflict` |
| merged → ready (repair) | a red batch blames this task and the stage is Maintained: revert | `reverted` event |
| any → held / back | owner Stop or Undo, question answered | `changes` |

**Checks chosen by stage and risk** (`shared/risk.ts`, the spec table):
- Prototype: static + the task's own checks.
- In development: static + own + "affected", from `affects` globs over changed paths (as in `oracle.sh`).
- Maintained: the full suite per change.
- Touching a sensitive area moves that one change up a column. This is judged on the planned `files` at triage and again on the actual diff in the tests job.
- The whole suite always runs once per batch on the main line (5 merges or 6 h).
- A command that already passed on the same tree is not run again (pass cache, 7 days).
- A failing command is rerun alone twice. If it then passes, it is recorded as flaky, not as a failure.

**Parallelism and overlap** (port `pick.py`):
- Order: repair tasks, then Critical, then goal rank, then priority, then `queue_pin`.
- A claim skips tasks whose `files` globs, or files changed by earlier attempts, overlap a running task's. Tasks with no known files count as one unit together, and `solo` tasks run alone. The skip records a `waiting_overlap` phase naming the other task.
- Engineer slots: `min(loop.engineers_max, machine.engineer_slots)`, at most N per provider. The slot is given back during tests, as `REDESIGN.md` concluded.

**Test queue:**
- `checks` jobs are claimed against `machine.test_slots` (default 1).
- Critical and repair go first, then FIFO.
- The phase cause reads "waiting for the tests · 3 ahead · about 12 min", from the median `check_runs.duration_ms`.

**Retries and escalation:**
- Attempts 1 and 2 use the assigned tier.
- After two counted failures the tier goes up, with the event "Lead moved … to Opus after two failed attempts". On "finish fast", a hard task also races two attempts.
- After `max_attempts`, a PM `split` job runs: children get `parent_id` and files that do not overlap.
- If it cannot be split, or the children fail too, a question goes to the owner.
- Not counted as attempts: `limit`, `env_failed`, `lost`, `requeued_red`.

**Red main line** (by stage):
- Prototype: keep going.
- In development: red, so only Critical and repair tasks are ready. A repair task is created automatically with the failing checks as its acceptance, and a bisect names the suspect.
- Maintained: bisect and revert the culprit in one commit, then reopen its task (port `nightly.sh`).
- A red main line that has not moved gets its batch again after 6 h.

**Pace and budget** (`shared/pace.ts`, run before every model job):
- Steady: the share used must stay within `week_share × time elapsed in the week`. Over that line, the wait cause reads "steady pace: 52% of 50% used · next start 14:10".
- Fast: no pacing line, the most engineers, the strong tier for hard tasks.
- Providers that do not report limits use a weekly dollar figure instead.
- When a provider's limit is hit, every job on that provider waits until `resetsAt`.
- Each run has a runaway cost cap (`maxUsd`).

**Crash recovery:**
- Server: on start, leased jobs past their `lease_until` are first given one more lease length to be heard (a report, `hello` or a heartbeat), because no computer could be heard while the server was off; no computer is marked asleep for being quiet in that time. Only then are the ones still silent marked `lost`. A job ended by putting a safety copy back (`lease_until` 0) is lost at once (V-920).
- Runner: `hello` reconciles what it was doing. A merge checks whether `head_sha` is already on the main line before acting. Each job runs exactly once by job id.

**Port, redesign, drop:**
- **Port:**
  - `pick.py`: ordering, overlap and tracks, simplified.
  - `oracle.sh`: layers, affects, pass cache, quarantine.
  - `guard.sh`: protected paths, test deletion, versions.
  - `sandbox.sh`: offscreen mode, plus a `screen` machine label.
  - `nightly.sh`: batch, flake rerun, bisect, revert.
  - `deploy.sh`: ssh+pct snapshot and pull+health.
  - `promote.sh`.
  - The rate-limit parsing in `usage.py`.
  - The slot fairness in `budget.sh`, simplified.
  - `PROMPT.md`, generalised into `server/engine/prompts/engineer.md`.
- **Redesign:**
  - `coord.sh` becomes scheduled lead role jobs, keeping its allow-list of fields it may set.
  - `lanes.py` becomes slot rules.
  - `team.sh` channel and `needs-human.md` become `events` and `questions`.
  - `backlog.json` and `state/*` become tables; locks become leases.
  - `features.sh` and `audit.sh` become people made from templates.
- **Drop:**
  - `kaiju.sh`: the product is the planner now.
  - The nested-Hyprland specifics, `versions.sh`, `release.sh`, `wire.sh`, `hard.txt` (replaced by `projects.owner_only_paths`), `share.py` (replaced by `people.spend_share`).

## 6. API surface (cookie session or token; all JSON; every text field comes back as `{tech, plain}`)
- **Shell:**
  - `GET /api/me` (user, mode, meters).
  - `PATCH /api/me/prefs`.
  - `GET /api/stream` (SSE).
  - `POST /api/undo/:changeId`.
  - `GET /api/health`.
- **Now:**
  - `GET /api/now?project=`: headline, red lines, questions, columns with counts and the first N cards, figures, team's moves.
  - `GET /api/tasks/:id`: strip, attempts, assignment and reason.
  - `POST /api/tasks/:id/hint|top|stop|assign`.
  - `GET /api/jobs/:id/log`.
  - `POST /api/questions/:id/answer {choice, text?}`: `text` is optional and counts only with the `retry` choice of a question that takes words (the list marks it `takesAnswer`). It is stored as the task's hint, together with what was asked when an engineer asked, so the next engineer is told; one Undo takes back the answer and the hint (V-1139).
  - `POST /api/questions/:id/dismiss`.
- **Idea and feedback:**
  - `POST /api/ideas`.
  - `POST /api/feedback`: replies with the outcome text.
  - `GET /api/ask?q=`: the chips "Why is it waiting?", "Merged today", "Failed today" are answered from tables.
- **Plan:**
  - `GET /api/plan`.
  - `POST /api/goals`, `PATCH /api/goals/:id`, `POST /api/goals/:id/move {dir}`.
  - `POST /api/ideas/:id/shape|drop`.
  - `GET /api/queue`.
  - `GET|POST /api/projects/:project/plan-items`, `PATCH /api/plan-items/:id` (text or slice), `POST /api/plan-items/:id/move {dir}`, `/drop`, `/keep`, `/open` (`server/routes/plan-items.ts`). Every change is one Undo.
- **Insights:** `GET /api/insights?since=&project=`.
- **Loops:**
  - `GET /api/loops`.
  - `POST /api/loops/:project/start|stop`.
  - `GET /api/providers`, `POST /api/providers/connect`, `PATCH|DELETE /api/providers/:id`.
  - `PUT|DELETE /api/providers/:id/key`, `GET|PUT /api/providers/:id/models`.
  - `GET /api/machines`.
  - `POST /api/machines/join-code`.
  - `PATCH /api/machines/:id`.
- **Setup editors** (one per kind, shared by the wizard and the full page):
  - `GET /api/setup/schema/:kind`, for kind = project|loop|person|preset.
  - `POST /api/:kind` (creates in `setting_up` state).
  - `PATCH /api/:kind/:id` (partial values, validated by the same schema).
  - `POST /api/projects/:id/read`: a job that reads the repository and returns suggestions.
  - `POST /api/people/:id/write-instructions`.
  - `GET|POST|PATCH|DELETE /api/assign-rules`, `POST /api/assign-rules/reorder`.
  - `POST /api/presets/from-loop/:project`, `POST /api/presets/import`.
- **Runner:** `/api/runner/*`, listed in 2.
- **Lifted:** auth, tokens, backups and copies.

**Live updates: SSE.** One connection carries small invalidation messages (`{topic:'tasks', project:'N'}`, with ids so the browser resumes after a drop), and screens refetch what changed. With many runners writing, that gives updates within seconds without polling every screen. Hono's `streamSSE` (`hono/streaming`) is already in the dependency. If the stream drops, the app polls every 30 s until it reconnects.

## 7. Web app structure
**Folders**
```
web/src/app/        App.tsx, TopBar.tsx, PhoneNav.tsx, router.tsx, panels (IdeaPanel, FeedbackPanel)
web/src/screens/    now/ plan/ insights/ loops/ loop/ setup/
web/src/setup/      SettingsForm.tsx (page), Wizard.tsx (one question per step), fields.tsx
web/src/components/ Button, Chip, StatusLine(+Why?), BoardCard, SidePanel, Segmented, SelectCard,
                    Meter, BarList, StackedBar, Field, Toast(+Undo), Paged, AssigneeChip, Words
web/src/lib/        api.ts, stream.ts, resource.ts, undo.ts, appearance.ts, mode.ts
web/src/styles/     tokens.css (the four .t-* blocks verbatim from SPEC.md:25-29), index.css
```

**Appearances**
- One class on `<html>` (`t-light|t-dark|t-amoled|t-eink`), default Dark.
- A pre-paint script, lifted from `web/public/theme.js`, sets it before the page draws.
- Tailwind v4 `@theme` maps tokens to classes (`--color-bg: var(--bg)`, giving `bg-bg`, `text-mut`, `border-line`), so markup never holds a raw colour.
- AMOLED chips always have a border.
- In E-ink, state is also shown by line style: `data-state` sets solid, dashed or double borders.

**State**
- No library. `resource.ts` is a URL-keyed cache with `useResource(url, topics)`; SSE topics mark entries stale.
- Changes are applied at once in the UI, with a toast offering Undo (the `changeId`). There are no confirmation dialogs; the planner's `Confirm` is dropped.

**E-ink**
- `useLive()` returns `manual` in E-ink. `stream.ts` then never opens, and Now shows "Updated 16:17 · Update now".
- `Paged` switches to "Next page".
- `.t-eink *` turns off motion. `prefers-reduced-motion` gets the same treatment.

**Simple and Advanced mode**
- `mode.ts` reads `prefs.mode`.
- `<Words t={x}/>` shows `x.plain` in Simple. In Advanced it shows `x.tech`, with the other one in a "Show details" disclosure.
- In Simple, fields marked `advanced` in the settings schema are hidden behind "More settings".

**One settings model for the wizard and the page**
- `shared/setup-schema.ts` declares, per kind, the field list: key, label, plain help, input type, options, default, validation, `step` (wizard order and grouping), `section` (page grouping), `advanced`, `showIf`.
- `Wizard.tsx` renders one step at a time; `SettingsForm.tsx` renders all sections. Both send the same partial `PATCH`, and the server validates with the same schema.
- The wizard saves each step into the real record (created in `setting_up` state), so it can be left and resumed, and Undo works on each step. There is no separate draft table.
- Screen tests use the lifted `test/fake-page.ts` and `settle.ts`.

## 8. Files to lift from Kaiju Planner (`/home/graveklar/Work/kaiju-planner`)
- `server/auth.ts`: keep `Auth`, `LoginLimiter`, `ApiTokens`, `isPrivateIp`. Rewrite `tokenMay` and `scopeNeeded` for the scopes `read|operate|full|runner`, and the token prefix.
- `server/app.ts:159-360`: becomes `server/http/guard.ts`. Keep the security headers, the cross-site block, login, logout, change-password and the token middleware with its bad-token limiter. Strip every entity, approval, connector, experimental, chat and room route, and the `principal: claude` drafts path.
- `server/db.ts`: keep `openData`, `keepCopyBeforeUpdate`, the fingerprint, the busy handling and the problem texts. Replace the `CREATE TABLE` block with numbered migrations; WAL.
- `server/backup.ts`, `server/daily-copies.ts`: keep. Make daily copies always on; remove the experimental switch.
- `server/index.ts`, `server/cli.ts`, `server/start-errors.ts`, `shared/passwordHelp.ts`: keep; rename strings.
- `ct/kaijuplanner.sh`, `install/kaijuplanner-install.sh`: rename to vibmngr. Add an optional "also install a runner here" step.
- `deploy/remote-update.sh` and its two test scripts: keep (forward-only, rollback, JSON last line).
- `web/public/sw.js`, `manifest.webmanifest`, `theme.js`, `fonts/`, `icons/`, `scripts/make-icons.mjs`: keep. `theme.js` gets the four appearance classes.
- `web/src/api.ts`, `toast.tsx`, `undo.ts`, `connection.ts`, `crash.ts`, `error-screen.tsx`, `login-expiry.ts`: keep the mechanisms, strip the planner types.
- `web/src/ui.tsx`: keep `cx`, `Button`, `useOnce`, `useLayer`, `useBackCloses`, `useTabInside`, `LoadState`. Strip `Confirm`, badges and feature bars.
- `test/fake-page.ts`, `settle.ts`, `text-order.ts`, `colour-contrast.ts` (run against all four appearances), and the `setup()` pattern from `test/api.test.ts:8-28`.
- `/home/graveklar/Work/kaiju-planner-board/shared/teamBoard.ts`: lift `boardColumns`, `priorityLetter` and `age`; drop `validateTeamBoard`, since the board comes from tables. `web/src/board.tsx`: lift its layout and the visibility handling of `followBoard`. `test/team-board.test.ts`: lift the column cases.
- **Not lifted:** `store.ts`, `bulk.ts`, `experimental.ts`, `ideas.ts`, `chat.ts`, `room.ts`, `mcp/server.ts` (perhaps later, as a read-only connector), and all of `shared/schema.ts`.

## 9. Build order
**Phase 0, one directed session.** Repo `~/Work/vibmngr`, containing:
- The lifted infrastructure, the v1 schema, `shared/words.ts`, `shared/setup-schema.ts`, `shared/flow.ts` and the `fake` adapter.
- The runner skeleton: join, hello, heartbeat, claim.
- The web shell: top bar, four tabs, four appearances, Simple and Advanced mode.
- `AGENTS.md`, and a `repos.json` entry for the existing loop.
- The 40 tasks below, seeded in the bash loop's `backlog.json` format.

Exit test: `npm run typecheck && node --test test/ && npm run build` all pass, and an end-to-end test where a runner with the fake adapter on a temporary git repo walks one task from ready to merged and writes `phases`, `attempts` and `model_runs`.

**Phase 1:** tasks KL-001 to KL-020 (engine). Exit: a real Claude task merges on a scratch repo.
**Phase 2:** KL-021 to KL-040 (roles and screens). Exit: every SPEC artboard renders its words from seeded data.
**Phase 3:** installer and a second machine. Exit: a laptop runner joins with one command and survives sleep.
**Phase 4:** the product runs its own repo, and the bash loop stops for it.

**The first 40 tasks.** [P] means it can run in parallel with every other [P] task in the same group; "after X" means it must wait for X.

*Engine (runner/ and shared/)*
- KL-001 [P] Claude Code adapter `run()` · `runner/adapters/claude-code.ts` · fixture streams (ok, error) parse to the right `RoleResult`.
- KL-002 Claude limit events and limit state · same file, after KL-001 · fixture with `rate_limit_event` gives `limitsSeen` and `limit.resetsAt`.
- KL-003 [P] OpenAI-compatible adapter, read roles, structured output · `runner/adapters/openai-compat.ts` · test against a local fake HTTP server.
- KL-004 [P] Runner install script and join · `install/runner-install.sh`, `server/routes/runner-join.ts` · join code is used once and expires; test.
- KL-005 [P] bubblewrap Spawner · `runner/sandbox.ts` · argv snapshot test; a write outside the writable paths fails when bwrap is present.
- KL-006 [P] Worktrees and `refs/attempts` · `runner/git.ts` · temporary-repo test: create, remove, keep for 14 days.
- KL-007 [P] Guard port · `shared/guard.ts` · cases ported from `loop/tests/guard-test.sh`.
- KL-008 [P] Checks layers and expects · `runner/checks.ts` · exit0 and `contains:` cases, timeout gives "could not run".
- KL-009 Pass cache · `runner/checks.ts`, after KL-008 · same tree and command is skipped; a ratchet pass is not cached.
- KL-010 Flake rerun · `runner/checks.ts`, after KL-009 · fails once then passes gives `flaky=1`.
- KL-011 [P] Test queue and estimate · `server/engine/queue.ts` · Critical goes first; position and minutes in the cause.
- KL-012 [P] Pick and overlap · `shared/pick.ts` · cases ported from `loop/tests/pick-test.py`.
- KL-013 [P] Risk rules · `shared/risk.ts` · the spec's stage table plus the sensitive-area raise, table-driven.
- KL-014 [P] Assignment rules and reasons · `shared/assign.ts` · the four spec rules, first match wins, with tech and plain reasons.
- KL-015 [P] Pace · `shared/pace.ts` · steady and fast decisions with a fixed clock; the dollar fallback.
- KL-016 [P] Merge job · `runner/merge.ts` · bare-remote test: fast-forward, checks again when the main line moved, conflict sets solo.
- KL-017 Escalation wiring · `server/engine/flow-apply.ts`, after KL-012 · tier up after 2 failures, then split, then a question; limits are not counted.
- KL-018 Batch and red main line · `server/engine/batch.ts`, `runner/batch.ts`, after KL-017 · red gives Critical only and a repair task.
- KL-019 Bisect and revert (Maintained) · `runner/bisect.ts`, after KL-018 · cases ported from `bisect-test.sh`.
- KL-020 Leases, spool, recovery · `server/engine/leases.ts`, `runner/spool.ts`, after KL-017 · lease expiry gives `lost`, not counted; a replay is idempotent.

*Roles and screens*
- KL-021 [P] PM triage job · `server/engine/roles/pm.ts` · only allowed fields are applied; a task without checks is refused.
- KL-022 [P] Lead job and team's moves · `server/engine/roles/lead.ts` · allowed fields only; events written.
- KL-023 [P] Reviewer job · `server/engine/roles/review.ts` · verdict schema; blocking findings send the task back to ready.
- KL-024 [P] Plain-words job and templates · `server/plain.ts`, `shared/words.ts` · every `fail_code` has a template; a model failure leaves the template text.
- KL-025 [P] Deploy modes · `runner/deploy.ts` · cases ported from `deploy-test.sh`.
- KL-026 [P] Now board · `web/src/screens/now/Board.tsx`, `shared/board.ts` · screen test shows the columns, counts and "Nothing here.".
- KL-027 Card detail panel · `web/src/screens/now/Detail.tsx`, after KL-026 · strip, attempts, assignee select, Good and Bad on merged cards.
- KL-028 [P] Needs you and answers · `web/src/screens/now/NeedsYou.tsx`, `server/routes/questions.ts` · an answer runs the choice's action.
- KL-029 [P] Red line, figures, team's moves · `web/src/screens/now/Status.tsx` · every wait line shows its cause.
- KL-030 [P] Idea and Feedback panels with screen pick · `web/src/app/panels/*`, `server/routes/feedback.ts` · the spec's reply texts.
- KL-031 [P] Plan screen · `web/src/screens/plan/*`, `server/routes/plan.ts` · move up and down, Top, Shape and Drop all have Undo.
- KL-032 [P] Insights queries · `server/insights.ts` · fixture run records reproduce the spec's figures.
- KL-033 Insights charts · `web/src/screens/insights/*`, after KL-032 · each legend repeats its words and figures.
- KL-034 [P] Loops tab: providers and machines · `web/src/screens/loops/*`, `server/routes/machines.ts` · "Add a machine" shows the one-line command.
- KL-035 [P] Wizard and page renderer · `web/src/setup/*` · the same schema gives the same PATCH from both views.
- KL-036 Loop page: preset, goal, stage, areas · `web/src/screens/loop/Settings.tsx`, after KL-035 · the live effect line changes with the goal.
- KL-037 People and AI-written instructions · `web/src/screens/loop/People.tsx`, `server/routes/people.ts`, after KL-035 · templates fill the form; instructions can be edited before start.
- KL-038 [P] "Who gets what" editor · `web/src/screens/loop/Rules.tsx`, `server/routes/rules.ts` · reorder, Remove with Undo.
- KL-039 Project setup with AI · `web/src/screens/setup/*`, `server/engine/roles/setup.ts`, after KL-035 · the repo-reading job fills the step 2 checklist.
- KL-040 [P] Phone Now and E-ink manual refresh · `web/src/app/PhoneNav.tsx`, `web/src/lib/live.ts`, `components/Paged.tsx` · in E-ink the stream never opens.

## 10. Open questions for the owner
1. The Maintained stage says "you" review and merge high-risk changes, and "you" release. Is that an approval gate you want, chosen by picking Maintained, or should it become automatic with Undo?
2. One login per install (your account plus tokens), or several people with their own logins? The second needs per-user permissions throughout.
3. Should provider API keys live on the server and be sent to runners per job, or only ever on each runner machine, entered there?
4. Is it fine that each project runs on exactly one machine at a time? This design depends on it to avoid merge locks across machines.
5. Should projects keep a separate integration branch that is promoted to `main` (as today), or should loops merge straight to `main`?

## Answers used until the owner says otherwise (2026-12-20)

1. Maintained and high risk: no approval gate. The change merges after tests and review on the strong tier, the owner is
   told in Needs you with "Undo this merge", and a release is one button. (The owner removed approval gates.)
   Replaced on 2026-12-22: the owner approves by default and can turn approvals off per project (`PRODUCT.md`).
2. One login per installation, plus access tokens (confirmed by the owner, 2026-12-22). `users` exists so settings can belong to a person later.
3. Provider keys are entered in the web app, kept on the server outside the database, and sent to a machine only with a
   job that needs them. Claude Code uses its own login on the machine.
4. One project runs on one machine at a time.
5. Loops merge to the main line directly. A separate release branch is optional per project.

Paths: Kaiju Planner is read from `/home/graveklar/Work/kaiju-planner-board` (branch `next` plus the live board).
