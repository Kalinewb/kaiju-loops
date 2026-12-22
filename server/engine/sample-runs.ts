// Sample data, the run records: what Insights, the test queue's estimate and the usage meters are worked out from
// (docs/ARCHITECTURE.md section 3). Model runs and test runs follow the attempts that sample-board.ts made, and every time
// is counted back from `now`. Every row belongs to a sample project or to the sample AI provider, so removeSampleData
// (sample-projects.ts) takes it all away. The figures are made up and must steer nothing real: claim.ts never paces by a
// sample provider's figure, and meters.ts shows one only while no real provider has a figure.
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Words } from '../../shared/api.ts';
import type { Tier } from '../../shared/runner-api.ts';
import { transaction } from '../db.ts';
import { readSampleMarker } from './sample-projects.ts';

/**
 * The sample data's own AI provider: nothing made up is ever recorded against one of the owner's. No machine has an
 * adapter for this kind, so none reports it and no real run is attached to this row.
 */
const PROVIDER = { id: 'sample-ai', name: 'Sample AI', kind: 'gemini-cli' };

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

type Role = 'build' | 'review' | 'triage' | 'lead';
type State = 'ok' | 'error' | 'limit' | 'timeout';
type Layer = 'static' | 'own' | 'affected' | 'full';

/** The kind of run each job does. A job that is not named here reads the work of others, like a reviewer. */
const ROLE_OF: Record<string, Role> = {
  engineer: 'build', 'dependency-updater': 'build', 'docs-writer': 'build', 'product-manager': 'triage', 'feature-designer': 'triage',
  lead: 'lead', 'release-manager': 'lead',
};
/** A typical run of each kind: tokens read, written and read again from the cache. */
const SIZE: Record<Role, [number, number, number]> = {
  build: [60_000, 14_000, 700_000], review: [35_000, 4_000, 200_000], triage: [9_000, 1_500, 30_000], lead: [6_000, 800, 20_000],
};
/** US dollars for a million tokens read, written and cached. */
const PRICE: Record<Tier, [number, number, number]> = { small: [1, 5, 0.1], standard: [3, 15, 0.3], strong: [5, 25, 0.5] };

/** How long a test run of each layer takes, in seconds. */
const SECONDS: Record<Layer, [number, number]> = { static: [8, 30], own: [20, 90], affected: [90, 240], full: [360, 660] };

/** How the build run of an attempt ended, when it did not simply finish. */
const BUILD_STATE: Record<string, State> = { limit: 'limit', env_failed: 'error', lost: 'timeout' };

/** The attempts that got as far as their tests. One stopped by the change rules runs none. */
const TESTED = ['merged', 'checks_failed', 'review_blocked', 'conflict', 'requeued_red'];
/** The attempts a reviewer read to the end. */
const REVIEWED = ['merged', 'review_blocked', 'conflict'];

/** Made-up usage, rising: how long ago each figure was seen, and the percent used then. */
const USAGE = [
  { window: 'week', resetsIn: 3 * DAY, every: 3 * HOUR, used: [41, 44, 47, 50, 53, 56, 60, 63, 66] },
  { window: 'five_hour', resetsIn: 2 * HOUR, every: 30 * MIN, used: [4, 11, 17, 24, 30, 36, 42] },
] as const;

interface Person { id: string; template: string; model_tier: Tier; effort: string }
interface Task { id: string; title: string; stage: string; files: string; size: string | null; created_at: number }
interface Attempt {
  id: string; task_id: string; n: number; machine_id: string | null; person_id: string | null; tier: Tier | null;
  started_at: number; ended_at: number | null; outcome: string | null;
}

export type SampleRunsAnswer =
  | { added: true; modelRuns: number; checkRuns: number; limitSamples: number }
  | ({ added: false; code: string } & Words);

const NO_WORK = {
  added: false, code: 'sample_no_attempts', tech: 'no attempts on a sample project: addSampleProjects and addSampleBoard come first',
  plain: 'There is no sample work yet, so there are no past runs to add.',
} as const;
const PRESENT = {
  added: false, code: 'sample_runs_present', tech: 'the sample_data marker already lists the sample provider',
  plain: 'The sample figures are already there.',
} as const;

/** The same made-up number between `from` and `to` every time for the same key. */
const pick = (key: string, from: number, to: number): number => from + createHash('sha1').update(key).digest().readUInt32BE(0) % (to - from + 1);

interface Run { role: Role; at: number; ms: number; state?: State; task?: string; attempt?: string; tier?: Tier; key: string }

/** Records one model run of a person, never later than `now`. Its cost follows from its tokens. */
function addRun(db: DatabaseSync, now: number, projectId: string, person: Person, run: Run): void {
  const tier = run.tier ?? person.model_tier;
  const scale = pick(run.key, 60, 180) / 100;
  const tokens = SIZE[run.role].map((n) => Math.round(n * scale)) as [number, number, number];
  const usd = tokens.reduce((total, n, i) => total + n * PRICE[tier][i]!, 0) / 1_000_000;
  const started = Math.min(run.at, now);
  db.prepare(`INSERT INTO model_runs (id, attempt_id, task_id, project_id, person_id, role, provider_id, effort, started_at, ended_at,
      cost_usd, cost_estimated, tokens_in, tokens_out, tokens_cache, state) VALUES (?,?,?,?,?,?,?,?,?,?,?,1,?,?,?,?)`)
    .run(randomUUID(), run.attempt ?? null, run.task ?? null, projectId, person.id, run.role, PROVIDER.id, person.effort,
      started, Math.min(started + run.ms, now), Math.round(usd * 10_000) / 10_000, ...tokens, run.state ?? 'ok');
}

/**
 * Records one finished test job of an attempt with its test runs. The job names no task: it has no log, so a task's card
 * must not offer one. Returns how many test runs it added.
 */
function addChecks(db: DatabaseSync, now: number, projectId: string, attempt: Attempt, task: Task, o: { flaky: boolean; cached: boolean }): number {
  const key = `${attempt.task_id}-${attempt.n}`;
  const failed = attempt.outcome === 'checks_failed';
  const own = (JSON.parse(task.files) as string[])[0]?.split('/').pop()?.replace(/\.\w+$/, '') ?? 'change';
  const layers: [Layer, string][] = [['static', 'npm run typecheck'], ['own', `node --test test/${own}.test.ts`]];
  // A failed run stops at the change's own test, and a run put back for a red main line never got further.
  if (!failed && attempt.outcome !== 'requeued_red') {
    layers.push(['affected', 'npm test']);
    if (task.size === 'M' || pick(key, 0, 2) === 0) layers.push(['full', 'npm run build']);
  }
  const started = Math.min(attempt.started_at + 3 * MIN, now);
  const runs = layers.map(([layer, cmd]) => {
    const cached = o.cached && layer === 'static';
    const ok = !(failed && layer === 'own');
    return { layer, cmd, cached, ok, ms: cached ? 0 : pick(`${key}-${layer}`, ...SECONDS[layer]) * 1000 };
  });
  const jobId = randomUUID();
  db.prepare(`INSERT INTO jobs (id, kind, attempt_id, project_id, machine_id, state, created_at, started_at, ended_at)
      VALUES (?,'checks',?,?,?,'done',?,?,?)`)
    .run(jobId, attempt.id, projectId, attempt.machine_id, started, started, Math.min(started + runs.reduce((total, r) => total + r.ms, 0), now));
  const insert = db.prepare(`INSERT INTO check_runs (id, job_id, attempt_id, layer, cmd, tree_sha, exit, ok, cached, flaky, queued_ms, duration_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  const tree = createHash('sha1').update(key).digest('hex');
  for (const r of runs) {
    insert.run(randomUUID(), jobId, attempt.id, r.layer, r.cmd, tree, r.ok ? 0 : 1, r.ok ? 1 : 0, r.cached ? 1 : 0,
      o.flaky && r.layer === 'own' ? 1 : 0, pick(`${key}-${r.layer}-wait`, 0, 90) * 1000, r.ms);
  }
  return runs.length;
}

/** The runs and test runs of one sample project. Returns how many test runs it added. */
function addProject(db: DatabaseSync, now: number, projectId: string, flakyLeft: { value: boolean }): number {
  const people = db.prepare('SELECT id, template, model_tier, effort FROM people WHERE project_id=? ORDER BY sort, rowid').all(projectId) as unknown as Person[];
  const tasks = db.prepare('SELECT id, title, stage, files, size, created_at FROM tasks WHERE project_id=? ORDER BY seq').all(projectId) as unknown as Task[];
  const attempts = db.prepare(`SELECT a.id, a.task_id, a.n, a.machine_id, a.person_id, a.tier, a.started_at, a.ended_at, a.outcome
      FROM attempts a JOIN tasks t ON t.id=a.task_id WHERE t.project_id=? ORDER BY t.seq, a.n`).all(projectId) as unknown as Attempt[];
  const of = (template: string) => people.find((p) => p.template === template);
  const run = (person: Person, r: Run) => addRun(db, now, projectId, person, r);
  let checks = 0;

  attempts.forEach((a, i) => {
    const task = tasks.find((t) => t.id === a.task_id)!;
    const key = `${a.task_id}-${a.n}`;
    const builder = people.find((p) => p.id === a.person_id) ?? of('engineer');
    if (builder) {
      run(builder, { role: 'build', key, at: a.started_at, ms: 3 * MIN, task: task.id, attempt: a.id, tier: a.tier ?? undefined,
        state: BUILD_STATE[a.outcome ?? ''] });
    }
    // An open attempt has been through a step when its task is already past it.
    const open = a.outcome === null;
    if (TESTED.includes(a.outcome ?? '') || (open && (task.stage === 'review' || task.stage === 'merging'))) {
      const flaky = flakyLeft.value && a.outcome === 'merged';
      if (flaky) flakyLeft.value = false;
      checks += addChecks(db, now, projectId, a, task, { flaky, cached: i % 4 === 1 });
    }
    const reviewer = of('reviewer');
    if (reviewer && (REVIEWED.includes(a.outcome ?? '') || (open && task.stage === 'merging'))) {
      run(reviewer, { role: 'review', key: `${key}-review`, at: a.started_at + 9 * MIN, ms: 2 * MIN, task: task.id, attempt: a.id });
    }
  });

  const pm = of('product-manager');
  if (pm) {
    // Every task that is out of triage was looked at once, when it was made.
    for (const t of tasks) if (t.stage !== 'triage') run(pm, { role: 'triage', key: `${t.id}-triage`, at: t.created_at, ms: MIN, task: t.id });
  }

  const lead = of('lead');
  if (lead) {
    for (let day = 0; day < 6; day++) {
      // The lead looks in twice a day. Now and then a run does not come back.
      for (const [n, ago] of [30 * MIN, 5 * HOUR].entries()) {
        const state: State = n === 1 && day === 2 ? 'timeout' : n === 1 && day === 4 ? 'error' : 'ok';
        run(lead, { role: 'lead', key: `${projectId}-lead-${day}-${n}`, at: now - day * DAY - ago, ms: MIN, state });
      }
    }
  }

  // The other people of the team do their rounds every other day.
  people.filter((p) => !['engineer', 'reviewer', 'product-manager', 'lead'].includes(p.template)).forEach((person, i) => {
    const role = ROLE_OF[person.template] ?? 'review';
    for (const day of [1, 3, 5]) run(person, { role, key: `${person.id}-${day}`, at: now - day * DAY - 2 * HOUR - i * 7 * MIN, ms: 4 * MIN });
  });
  // Whoever had nothing to do above still has one run, so that every job of the team is on Insights.
  for (const person of people) {
    if (db.prepare('SELECT 1 FROM model_runs WHERE person_id=?').get(person.id)) continue;
    run(person, { role: ROLE_OF[person.template] ?? 'review', key: `${person.template}-once`, at: now - DAY, ms: 2 * MIN });
  }
  return checks;
}

/** Makes the sample provider, lists it in the marker so that it is removed again, and gives it its usage figures. */
function addUsage(db: DatabaseSync, now: number): number {
  const marker = readSampleMarker(db)!;
  db.prepare("INSERT INTO providers (id, kind, name, models, reports_limits, created_at) VALUES (?,?,?,'[]',1,?)")
    .run(PROVIDER.id, PROVIDER.kind, PROVIDER.name, now);
  db.prepare("UPDATE settings SET value=? WHERE key='sample_data'").run(JSON.stringify({ ...marker, providers: [...marker.providers, PROVIDER.id] }));
  const insert = db.prepare('INSERT INTO limit_samples (provider_id, "window", used_pct, resets_at, at) VALUES (?,?,?,?,?)');
  let added = 0;
  for (const { window, resetsIn, every, used } of USAGE) {
    used.forEach((pct, i) => insert.run(PROVIDER.id, window, pct, now + resetsIn, now - (used.length - 1 - i) * every));
    added += used.length;
  }
  return added;
}

/**
 * Adds the sample run records, all or nothing. Refuses, and writes nothing, when the sample projects have no attempts to
 * follow or when the figures are already there.
 */
export function addSampleRuns(db: DatabaseSync, now: number): SampleRunsAnswer {
  return transaction(db, (): SampleRunsAnswer => {
    const marker = readSampleMarker(db);
    if (!marker) return NO_WORK;
    if (marker.providers.includes(PROVIDER.id)) return PRESENT;
    const tried = db.prepare('SELECT 1 FROM attempts a JOIN tasks t ON t.id=a.task_id WHERE t.project_id=?');
    if (!marker.projects.some((id) => tried.get(id))) return NO_WORK;

    const limitSamples = addUsage(db, now);
    const flakyLeft = { value: true };
    let checkRuns = 0;
    for (const projectId of marker.projects) checkRuns += addProject(db, now, projectId, flakyLeft);
    const { n: modelRuns } = db.prepare('SELECT count(*) AS n FROM model_runs WHERE provider_id=?').get(PROVIDER.id) as { n: number };
    return { added: true, modelRuns, checkRuns, limitSamples };
  });
}
