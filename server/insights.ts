// The figures of the Insights screen, read from the run records (docs/ARCHITECTURE.md section 3). Only reads, and no
// clock: the caller passes the range, so the same rows always give the same figures.
// Every figure says how much it rests on (`basis`). With nothing to rest on its value is null or empty, never a
// made-up zero share or average, and `note` says so in both wordings.
import type { DatabaseSync } from 'node:sqlite';
import type { Words } from '../shared/api.ts';
import type { Figure, Note, ProjectRef, TimeGroup } from '../shared/insights.ts';

export type { Figure, Note, TimeGroup };
export type Project = ProjectRef;

export interface InsightsRange {
  /** Epoch ms, both ends included. `until` is the caller's "now": a phase still open is counted up to it. */
  since: number;
  until: number;
  /** Only this project. Left out: every project. */
  projectId?: string;
}

const NO_DATA = {
  no_merges: { tech: 'no tasks with merged_at in range', plain: 'Nothing has been merged in this time.' },
  no_attempts: { tech: 'no counted attempts ended in range', plain: 'No attempt has finished in this time.' },
  no_merged_cost: { tech: 'no merged task or no priced model run in range', plain: 'There is not enough yet to work out what a merged task costs.' },
  no_cost: { tech: 'no priced model run in range', plain: 'No spending has been recorded in this time.' },
  no_time: { tech: 'no phase time in range', plain: 'No working or waiting time has been recorded in this time.' },
  no_failures: { tech: 'no failed or requeued attempt ended in range', plain: 'No attempt has failed in this time.' },
  no_limit_samples: { tech: 'no limit_samples rows', plain: 'No usage figures have been reported yet.' },
} satisfies Record<string, Words>;

const figure = (basis: number, code: keyof typeof NO_DATA): Figure => ({ basis, note: basis > 0 ? null : { code, ...NO_DATA[code] } });
const ratio = (part: number, whole: number): number | null => (whole > 0 ? part / whole : null);
const sum = <T>(rows: T[], of: (row: T) => number) => rows.reduce((total, row) => total + of(row), 0);

function projects(db: DatabaseSync, r: InsightsRange): Project[] {
  return db.prepare('SELECT id AS projectId, name FROM projects WHERE ?1 IS NULL OR id = ?1 ORDER BY created_at, name, id')
    .all(r.projectId ?? null) as unknown as Project[];
}

/** Runs a query with the range bound to :since, :until and :project (null for every project). */
function rows<T>(db: DatabaseSync, r: InsightsRange, sql: string): T[] {
  const statement = db.prepare(sql);
  statement.setAllowUnknownNamedParameters(true);
  return statement.all({ since: r.since, until: r.until, project: r.projectId ?? null }) as T[];
}

const MERGED = `SELECT project_id AS projectId, merged_at AS mergedAt FROM tasks
  WHERE merged_at BETWEEN :since AND :until AND (:project IS NULL OR project_id = :project)`;

/** "Merged": tasks merged, per project and in all. */
export function mergedPerProject(db: DatabaseSync, r: InsightsRange) {
  const merged = rows<{ projectId: string }>(db, r, MERGED);
  return {
    total: merged.length,
    ...figure(merged.length, 'no_merges'),
    projects: projects(db, r).map((p) => {
      const n = merged.filter((m) => m.projectId === p.projectId).length;
      return { ...p, merged: n, ...figure(n, 'no_merges') };
    }),
  };
}

/** "Attempts that ended in a merge": of the finished attempts that count against their task. */
export function attemptsMergedShare(db: DatabaseSync, r: InsightsRange) {
  const attempts = rows<{ projectId: string; outcome: string | null }>(db, r, `SELECT t.project_id AS projectId, a.outcome FROM attempts a JOIN tasks t ON t.id = a.task_id
    WHERE a.counted = 1 AND a.ended_at BETWEEN :since AND :until AND (:project IS NULL OR t.project_id = :project)`);
  return {
    projects: projects(db, r).map((p) => {
      const own = attempts.filter((a) => a.projectId === p.projectId);
      const merged = own.filter((a) => a.outcome === 'merged').length;
      return { ...p, merged, attempts: own.length, share: ratio(merged, own.length), ...figure(own.length, 'no_attempts') };
    }),
  };
}

interface Run { projectId: string | null; costUsd: number; attemptId: string | null; workMerged: number; template: string | null }

/** Every priced model run started in the range. A run without a price is left out of all money figures. */
function pricedRuns(db: DatabaseSync, r: InsightsRange): Run[] {
  return rows<Run>(db, r, `SELECT m.project_id AS projectId, m.cost_usd AS costUsd, a.id AS attemptId,
      COALESCE(t.merged_at <= :until, 0) AS workMerged, p.template
    FROM model_runs m
    LEFT JOIN attempts a ON a.id = m.attempt_id
    LEFT JOIN tasks t ON t.id = a.task_id
    LEFT JOIN people p ON p.id = m.person_id
    WHERE m.cost_usd IS NOT NULL AND m.started_at BETWEEN :since AND :until AND (:project IS NULL OR m.project_id = :project)`);
}

/** "Cost per merged task": all that was spent, over the tasks merged. In US dollars at API prices. */
export function costPerMergedTask(db: DatabaseSync, r: InsightsRange) {
  const runs = pricedRuns(db, r);
  const merged = rows<{ projectId: string }>(db, r, MERGED);
  return {
    projects: projects(db, r).map((p) => {
      const own = runs.filter((x) => x.projectId === p.projectId);
      const n = merged.filter((m) => m.projectId === p.projectId).length;
      const spentUsd = sum(own, (x) => x.costUsd);
      const basis = n > 0 ? own.length : 0;
      return { ...p, merged: n, spentUsd, usdPerTask: basis > 0 ? spentUsd / n : null, ...figure(basis, 'no_merged_cost') };
    }),
  };
}

/** "Spent on work that did not merge": of what was spent on attempts, the part on tasks that are not merged. */
export function spendOnUnmergedWork(db: DatabaseSync, r: InsightsRange) {
  const runs = pricedRuns(db, r).filter((x) => x.attemptId !== null);
  return {
    projects: projects(db, r).map((p) => {
      const own = runs.filter((x) => x.projectId === p.projectId);
      return { ...p, unmergedUsd: sum(own.filter((x) => !x.workMerged), (x) => x.costUsd), totalUsd: sum(own, (x) => x.costUsd), ...figure(own.length, 'no_cost') };
    }),
  };
}

const TIME_GROUPS: readonly TimeGroup[] = ['waiting', 'building', 'tests', 'review', 'held', 'asleep'];

/** The design's bar: every `waiting_*` phase not named here is "waiting". Merging runs checks, so it is with the tests. */
const groupOf = (phase: string): TimeGroup => {
  if (phase === 'building' || phase === 'review' || phase === 'held' || phase === 'asleep') return phase;
  if (phase === 'tests' || phase === 'waiting_tests' || phase === 'merging') return 'tests';
  return 'waiting';
};

/**
 * "Where does an attempt's time go?": time per phase and per group of phases, cut to the range. With `asleep` false,
 * the time a machine was asleep is left out of the figures and of the total.
 */
export function timeByPhase(db: DatabaseSync, r: InsightsRange, { asleep }: { asleep: boolean }) {
  const phases = rows<{ projectId: string; phase: string; ms: number }>(db, r, `SELECT project_id AS projectId, phase,
      MIN(COALESCE(ended_at, :until), :until) - MAX(started_at, :since) AS ms
    FROM phases
    WHERE started_at < :until AND COALESCE(ended_at, :until) > :since AND (:project IS NULL OR project_id = :project)`)
    .filter((x) => x.ms > 0 && (asleep || x.phase !== 'asleep'));
  return {
    includesAsleep: asleep,
    projects: projects(db, r).map((p) => {
      const own = phases.filter((x) => x.projectId === p.projectId);
      const totalMs = sum(own, (x) => x.ms);
      const part = (ms: number) => ({ ms, share: ratio(ms, totalMs) });
      return {
        ...p,
        totalMs,
        phases: [...new Set(own.map((x) => x.phase))].map((phase) => ({ phase, ...part(sum(own.filter((x) => x.phase === phase), (x) => x.ms)) })),
        groups: TIME_GROUPS.filter((g) => asleep || g !== 'asleep').map((group) => ({ group, ...part(sum(own.filter((x) => groupOf(x.phase) === group), (x) => x.ms)) })),
        ...figure(own.length, 'no_time'),
      };
    }),
  };
}

/** YYYY-MM-DD of a time, in a time zone. */
function dayIn(timeZone: string): (at: number) => string {
  const format = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return (at) => {
    const part = Object.fromEntries(format.formatToParts(at).map((x) => [x.type, x.value]));
    return `${part.year}-${part.month}-${part.day}`;
  };
}

/** "How many merged each day?": every day of the range in the reader's time zone, days with none included. */
export function mergedPerDay(db: DatabaseSync, r: InsightsRange, { timeZone = 'UTC' }: { timeZone?: string } = {}) {
  const dayOf = dayIn(timeZone);
  const days: string[] = [];
  const last = dayOf(r.until);
  for (let at = Date.parse(`${dayOf(r.since)}T00:00:00Z`); ; at += 86_400_000) {
    const day = new Date(at).toISOString().slice(0, 10);
    if (day > last) break;
    days.push(day);
  }
  const merged = rows<{ projectId: string; mergedAt: number }>(db, r, MERGED).map((m) => ({ projectId: m.projectId, day: dayOf(m.mergedAt) }));
  return {
    projects: projects(db, r).map((p) => {
      const own = merged.filter((m) => m.projectId === p.projectId);
      return { ...p, days: days.map((day) => ({ day, merged: own.filter((m) => m.day === day).length })), ...figure(own.length, 'no_merges') };
    }),
  };
}

/** The short names of the bars under "Why do attempts fail?". */
export const FAILURES: Record<string, Words> = {
  checks_failed: { tech: 'checks_failed', plain: 'Tests' },
  build_failed: { tech: 'build_failed', plain: 'No usable change' },
  review_blocked: { tech: 'review_blocked', plain: 'Review' },
  guard_blocked: { tech: 'guard_blocked', plain: 'Change rules' },
  conflict: { tech: 'conflict', plain: 'Merge conflict' },
  conflict_checks: { tech: 'conflict_checks', plain: 'Tests, together with newer work' },
  conflict_taken_out: { tech: 'conflict_taken_out', plain: 'Change was taken back out' },
  requeued_red: { tech: 'requeued_red', plain: 'Waited because the main line was red' },
};

/** What an unknown failure code is called. */
export const FAILURE_FALLBACK = 'Something else';

/**
 * SQL for an attempt's failure code, for a query where `attempts` is `a`: the recorded code, else the outcome. A merge
 * records 'conflict' for every change it sends back, so for that code the newest merge result says which it was: `why`
 * 'checks' or 'taken_out'. Anything else, and no merge result at all, is a real clash.
 */
export const FAILURE_CODE = `CASE WHEN COALESCE(a.fail_code, a.outcome) = 'conflict' THEN
    CASE (SELECT json_extract(j.result, '$.why') FROM jobs j
        WHERE j.task_id = a.task_id AND j.attempt_id = a.id AND j.kind = 'merge' AND j.result IS NOT NULL
        ORDER BY j.created_at DESC, j.rowid DESC LIMIT 1)
      WHEN 'checks' THEN 'conflict_checks' WHEN 'taken_out' THEN 'conflict_taken_out' ELSE 'conflict' END
  ELSE COALESCE(a.fail_code, a.outcome) END`;

/**
 * "Why do attempts fail?": attempts that counted as a failed try, plus those put back because the main line was red.
 * Pauses that are nobody's failure (a usage limit, a lost machine, a stop, a question) are not listed. Largest first.
 */
export function failureReasons(db: DatabaseSync, r: InsightsRange) {
  const failed = rows<{ projectId: string; code: string }>(db, r, `SELECT t.project_id AS projectId,
      CASE WHEN a.outcome = 'requeued_red' THEN a.outcome ELSE ${FAILURE_CODE} END AS code
    FROM attempts a JOIN tasks t ON t.id = a.task_id
    WHERE (a.outcome = 'requeued_red' OR (a.counted = 1 AND a.outcome <> 'merged'))
      AND a.ended_at BETWEEN :since AND :until AND (:project IS NULL OR t.project_id = :project)`);
  return {
    projects: projects(db, r).map((p) => {
      const own = failed.filter((x) => x.projectId === p.projectId);
      const reasons = [...new Set(own.map((x) => x.code))]
        .map((code) => ({ code, ...(FAILURES[code] ?? { tech: code, plain: FAILURE_FALLBACK }), attempts: own.filter((x) => x.code === code).length }))
        .sort((a, b) => b.attempts - a.attempts || a.code.localeCompare(b.code));
      return { ...p, reasons, ...figure(own.length, 'no_failures') };
    }),
  };
}

/**
 * "Who spends the money?": spend by the template of the person who ran, largest first. `template` is null for runs
 * with no person on record. `basis` counts priced runs.
 */
export function spendByTemplate(db: DatabaseSync, r: InsightsRange) {
  const runs = pricedRuns(db, r);
  return {
    projects: projects(db, r).map((p) => {
      const own = runs.filter((x) => x.projectId === p.projectId);
      const totalUsd = sum(own, (x) => x.costUsd);
      const templates = [...new Set(own.map((x) => x.template))]
        .map((template) => {
          const usd = sum(own.filter((x) => x.template === template), (x) => x.costUsd);
          return { template, usd, share: ratio(usd, totalUsd) };
        })
        .sort((a, b) => b.usd - a.usd || String(a.template).localeCompare(String(b.template)));
      return { ...p, totalUsd, templates, ...figure(own.length, 'no_cost') };
    }),
  };
}

export interface LimitSample { providerId: string; provider: string; window: 'five_hour' | 'week'; usedPct: number; resetsAt: number | null; at: number }

/**
 * The newest usage figure of each provider and window as of `until`, however old: `at` says when it was seen. A plan's
 * limit is shared by all projects, so neither `since` nor the project filter applies.
 */
export function latestLimitSamples(db: DatabaseSync, r: Pick<InsightsRange, 'until'>) {
  const samples = db.prepare(`SELECT providerId, provider, "window", usedPct, resetsAt, at FROM (
      SELECT s.provider_id AS providerId, p.name AS provider, s."window", s.used_pct AS usedPct, s.resets_at AS resetsAt, s.at,
        ROW_NUMBER() OVER (PARTITION BY s.provider_id, s."window" ORDER BY s.at DESC, s.rowid DESC) AS newest
      FROM limit_samples s JOIN providers p ON p.id = s.provider_id WHERE s.at <= ?
    ) WHERE newest = 1 ORDER BY provider, providerId, "window" DESC`).all(r.until) as unknown as LimitSample[];
  return { samples, ...figure(samples.length, 'no_limit_samples') };
}
