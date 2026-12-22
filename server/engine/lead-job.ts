// The lead runs every few minutes (docs/ARCHITECTURE.md sections 4 and 5): a running loop whose lead person is set to run
// every so many minutes is given a lead job, and the answer is applied with its reasons (roles/lead.ts). The lead has no
// task, so its job has none either.
//
// Nothing here is stored beyond the jobs that already exist, so what to do next is read from them: a lead is due when none is
// open and the newest one (whatever became of it: an answer, a limit, a failure, a lost lease) was made long enough ago.
import type { DatabaseSync } from 'node:sqlite';
import type { LeadPayload, RoleJobResult } from '../../shared/runner-api.ts';
import type { EngineContext, Outbox } from './context.ts';
import { personInstructions } from './instructions.ts';
import { createJob, getJob, leaseJob } from './jobs.ts';
import type { JobRow } from './jobs.ts';
import { LEAD_SCHEMA, applyLead } from './roles/lead.ts';
import { buildLeadPrompt } from './roles/lead-prompt.ts';
import { scheduleDue } from '../../shared/schedule.ts';
import type { Runs } from '../../shared/presets.ts';
import { scheduleFacts } from './schedule-facts.ts';
import { personOfTemplate } from './triage.ts';

/** The most one lead run may take and cost. */
export const LEAD_MAX_SECONDS = 10 * 60;
export const LEAD_MAX_USD = 2;
/** A lead job belongs to no task, so it has no task's priority. */
const LEAD_JOB_PRIORITY = 0;

/** The jobs of the lead. */
export const LEAD_JOBS = "kind='role' AND json_extract(payload,'$.role_name')='lead'";

/** How many lead jobs of the project are open (queued, or leased to a machine). */
export function openLeadJobs(db: DatabaseSync, projectId: string): number {
  return (db.prepare(`SELECT count(*) AS n FROM jobs WHERE project_id=? AND ${LEAD_JOBS} AND state IN ('queued','leased')`).get(projectId) as { n: number }).n;
}

/**
 * Is the lead of this project to be asked now? Its person (made from the "lead" template, a working one first) is working and
 * runs every so many minutes; the project has work that is not merged or dropped; no lead job is open; and the newest one was
 * made at least that many minutes ago. Any other way of running is not scheduled yet and never runs.
 */
export function leadDue(db: DatabaseSync, projectId: string, now: number): boolean {
  const lead = personOfTemplate(db, projectId, 'lead');
  if (lead.id === null) return false;
  const p = db.prepare('SELECT working, runs, runs_arg FROM people WHERE id=?').get(lead.id) as { working: number; runs: string; runs_arg: number | null };
  if (p.working !== 1 || p.runs !== 'every_minutes') return false;
  if (!db.prepare("SELECT 1 FROM tasks WHERE project_id=? AND stage NOT IN ('merged','dropped') LIMIT 1").get(projectId)) return false;
  if (openLeadJobs(db, projectId) > 0) return false;
  const last = db.prepare(`SELECT max(created_at) AS at FROM jobs WHERE project_id=? AND ${LEAD_JOBS}`).get(projectId) as { at: number | null };
  return scheduleDue({ runs: p.runs as Runs, runs_arg: p.runs_arg }, scheduleFacts(db, projectId, now, last.at));
}

/**
 * Makes the lead job of a project and leases it to the machine at once. Returns null when the project is gone.
 */
export function startLeadJob(ctx: EngineContext, ob: Outbox, projectId: string, machineId: string): JobRow | null {
  const { db } = ctx;
  const now = ctx.now();
  const prompt = buildLeadPrompt(db, projectId, now);
  if (prompt === null) return null;
  const project = db.prepare('SELECT id, key, name, repo_url, main_branch FROM projects WHERE id=?').get(projectId) as unknown as LeadPayload['project'];
  const lead = personOfTemplate(db, projectId, 'lead');
  const instructions = personInstructions(db, lead.id);
  const payload: LeadPayload = {
    kind: 'role', role_name: 'lead', person_id: lead.id, project, prompt, schema: LEAD_SCHEMA, role: lead.role, max_seconds: LEAD_MAX_SECONDS, max_usd: LEAD_MAX_USD,
    ...(instructions ? { instructions } : {}),
  };
  const id = createJob(db, { kind: 'role', projectId, machineId, priority: LEAD_JOB_PRIORITY, payload }, now);
  leaseJob(db, id, now, ctx.leaseMs);
  return getJob(db, id)!;
}

type Done = { result: RoleJobResult } | { error: string };

/**
 * A lead job ended. A usable answer is applied (roles/lead.ts writes the moves, with both wordings, and the Undo line); a
 * limit, a failure of the machine or any other end writes nothing, and the next run waits for its time as for any other.
 * Call inside the transaction that ended the job.
 */
export function finishLead(ctx: EngineContext, ob: Outbox, job: JobRow, done: Done): void {
  if (!('result' in done) || done.result.outcome !== 'ok') return;
  const personId = (JSON.parse(job.payload) as { person_id?: string | null }).person_id ?? undefined;
  // The screens are told through the outbox of the whole finish, so only after it has committed.
  const applied = applyLead({ ...ctx, publish: (m) => ob.add(m.topic, m.project) }, job.project_id, done.result.answer, { personId });
  if (applied.ok && applied.applied.length) {
    const { key } = ctx.db.prepare('SELECT key FROM projects WHERE id=?').get(job.project_id) as { key: string };
    ob.add('plan', key);
  }
}
